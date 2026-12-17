import { rmSync } from "node:fs";
import { createApp } from "./app.ts";
import { createApprovalService } from "./approvals/service.ts";
import { createPasswordHasher } from "./auth/password.ts";
import { passiveJudgeEvaluator, TurnBridge } from "./bots/bridge.ts";
import { unavailableProvisioner, unixControlProvisioner } from "./bots/provisioner.ts";
import { BrowserService } from "./browser/service.ts";
import { browserExecutors } from "./browser/tools.ts";
import { createBrowserViewSocket } from "./browser/view.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { cimdDocument, connectorOAuthUrls } from "./connectors/cimd.ts";
import { mcpExecutor, mcpToolSource } from "./connectors/executor.ts";
import { createToolSync } from "./connectors/sync.ts";
import { connectPostgres, createPostgresClient } from "./db/client.ts";
import { latestMigrationId, loadMigrations, MigrationError, migrate } from "./db/migrate.ts";
import { RealtimeHub } from "./events/hub.ts";
import { createEventSocket } from "./events/socket.ts";
import { createFirecrawlHealth } from "./firecrawl/health.ts";
import { pushLimit } from "./git/body.ts";
import { gitBackend } from "./git/proxy.ts";
import { isDatabaseReady } from "./health.ts";
import { createKeyRequestService } from "./key-requests/service.ts";
import { configureLogSink, errorCode, isTransient, log } from "./log.ts";
import { bridgePaths, serveChannelBridge } from "./machine/bridge.ts";
import { MachineChannel } from "./machine/channel.ts";
import { claudeLogin, claudeStatus } from "./machine/claude.ts";
import { CredentialStore } from "./machine/credentials.ts";
import type { MachineLogger } from "./machine/supervisor.ts";
import { createMailOutbox } from "./mail/outbox.ts";
import { createMailPoller } from "./mail/poller.ts";
import { mailExecutors, withMailPolicy } from "./mail/tools.ts";
import { startMaintenance } from "./maintenance.ts";
import { MemoryStore } from "./memory/store.ts";
import { createGuardedFetch } from "./net/guarded-fetch.ts";
import { createPushService } from "./push/service.ts";
import { createRouterChain, routerStatus, vaultServiceKeys } from "./router/chain.ts";
import { createHaikuStep } from "./router/haiku.ts";
import { createJevStep } from "./router/jev.ts";
import { KeyHealth } from "./router/key.ts";
import { scheduler } from "./routines/scheduler.ts";
import { MAX_BODY, webhookListener } from "./routines/webhooks.ts";
import { startServer } from "./server.ts";
import { SessionCoordinator } from "./sessions/coordinator.ts";
import { TurnJudges } from "./sessions/judges/supervisor.ts";
import { builtinExecutors, createExecutorRegistry, gitOpenPrExecutor } from "./tools/executors.ts";
import { createToolGateway } from "./tools/gateway.ts";
import { resolveGrantRules } from "./tools/grants.ts";
import { UsageRecorder } from "./usage/recorder.ts";
import { vaultClient } from "./vault/client.ts";
import { vaultResolver } from "./vault/resolve.ts";
import { loadWebAssets } from "./web/assets.ts";
import { whatsappWebhookOrigin } from "./whatsapp/account.ts";
import { createTextApprovals } from "./whatsapp/approvals.ts";
import { anthropicSummarizer, createWhatsAppDigest } from "./whatsapp/digest.ts";
import { createWhatsMiauGateway } from "./whatsapp/gateway/whatsmiau.ts";
import { createWhatsAppEngine } from "./whatsapp/inbound.ts";
import { createOutbox } from "./whatsapp/outbox.ts";
import { whatsappExecutors } from "./whatsapp/tools.ts";
import { createWhatsAppWebhook, WHATSAPP_MAX_BODY } from "./whatsapp/webhook.ts";

const MIGRATE_ATTEMPTS = 30;
const RETRY_MS = 2000;

// Nenhum erro chega cru à saída: a mensagem de um driver ou do parser de URL pode trazer a senha.
const fatal = (err: unknown) => {
  log("error", "falha inesperada", { code: errorCode(err) });
  process.exit(1);
};
process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (err) {
  log("error", err instanceof ConfigError ? err.message : "configuração inválida");
  process.exit(1);
}
if (config.logDir !== undefined) configureLogSink({ dir: config.logDir });

let client: ReturnType<typeof createPostgresClient>;
try {
  client = createPostgresClient(connectPostgres(config.databaseUrl));
} catch (err) {
  log("error", "DATABASE_URL inválida", { code: errorCode(err) });
  process.exit(1);
}
const migrations = loadMigrations();
const latest = latestMigrationId(migrations);
let migrated = false;

const machineLog: MachineLogger = (level, msg, fields) => {
  if (fields === undefined) {
    log(level, msg);
    return;
  }
  const normalized: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(fields)) normalized[k] = typeof v === "boolean" ? (v ? 1 : 0) : v;
  log(level, msg, normalized);
};

const hub = new RealtimeHub();
// Toda saída do servidor para terceiros passa pela checagem de destino e, se configurado, pelo egress-server.
const guardedFetch = createGuardedFetch(
  config.egressServerProxy !== undefined ? { proxy: config.egressServerProxy } : {},
);
const push = createPushService({
  client,
  send: async (endpoint, init) => ({ status: (await guardedFetch(endpoint, init)).status }),
  ...(config.vapidPrivateKey !== undefined ? { vapidPrivateKey: config.vapidPrivateKey } : {}),
  ...(config.vapidSubject !== undefined
    ? { subject: config.vapidSubject }
    : config.webOrigin !== undefined
      ? { subject: config.webOrigin }
      : {}),
});
const vaultSocket = vaultClient();
const resolver = vaultResolver(client, vaultSocket, new CredentialStore());
// Roteador de canais (#302): Jev → Haiku 5.5 → regras, com as chaves do Vault do workspace (chamador `service`) e a
// saída protegida, sem seguir redirecionamento (os pedidos levam a chave).
const routerKeys = vaultServiceKeys(client, resolver);
const routerHealth = new KeyHealth();
const routerStep = {
  keys: routerKeys,
  health: routerHealth,
  fetch: createGuardedFetch({
    maxRedirects: 0,
    ...(config.egressServerProxy !== undefined ? { proxy: config.egressServerProxy } : {}),
  }),
};
const channelRouter = createRouterChain({ steps: [createJevStep(routerStep), createHaikuStep(routerStep)] });
let approvals: ReturnType<typeof createApprovalService>;
const channel = new MachineChannel({
  log: machineLog,
  decideTool: (call) => approvals.asToolDecider()(call),
});
approvals = createApprovalService({ sql: client, hub, channel, log: machineLog, push });
const keyRequests = createKeyRequestService({
  sql: client,
  hub,
  vaultResolver: resolver,
  channel,
  log: machineLog,
});
// Conectores MCP (#283, #284): formulários com código, refresh token ou segredo de cliente e pedidos com token nunca
// seguem um redirecionamento.
const connectorFetch = createGuardedFetch({
  maxRedirects: 0,
  ...(config.egressServerProxy !== undefined ? { proxy: config.egressServerProxy } : {}),
});
const connectorTokens = { client, socket: vaultSocket, fetch: connectorFetch, hub };
const toolSync = createToolSync(connectorTokens);
// E-mail dos bots (#287): IMAP/SMTP pelo proxy de saída do servidor.
const mailAdapter = config.egressServerProxy !== undefined ? { proxy: config.egressServerProxy } : {};
const git = { sql: client, vault: resolver, github: fetch, maxPushBytes: pushLimit(process.env.GIT_MAX_PUSH_BYTES) };
// Aprovação por texto na conversa comigo mesmo do WhatsApp (#291): mesma rota de `tool_approval`.
const textApprovals = createTextApprovals({ client, hub, decide: (input) => approvals.decideAsOwner(input) });
const toolGateway = createToolGateway({
  hub,
  executors: createExecutorRegistry([
    ...builtinExecutors(),
    ...whatsappExecutors(),
    ...mailExecutors({ socket: vaultSocket, adapter: mailAdapter }),
    gitOpenPrExecutor(git),
    mcpExecutor(connectorTokens),
    // Browser do bot (#295): o servidor autoriza e o runner executa.
    ...browserExecutors(),
  ]),
  // Ferramentas `mcp.<slug>.*` dos conectores do projeto do turno (#284).
  dynamicTools: [mcpToolSource],
  // Permissões de git do bot mais as regras de `bot_tool_grant` do projeto do turno (vínculo ativo).
  // E-mail (#287): `mail_bot_access` concede `email:read`/`email:send` e o escopo de destinatários.
  resolvePolicy: async (scope) => withMailPolicy(client, scope, { grants: await resolveGrantRules(client, scope) }),
  sql: client,
  log: machineLog,
  approvalHook: {
    onPending: async (tx, pending) => {
      await approvals.approvalHook.onPending(tx, pending);
      await textApprovals.onPending(tx, pending);
    },
  },
  keyRequestHook: keyRequests.keyRequestHook,
});
approvals.attachGateway(toolGateway);
keyRequests.attachGateway(toolGateway);
// WhatsApp (#290): só com `WHATSMIAU_URL`. Toda chamada ao WhatsMiau sai pela saída protegida, sem seguir redirecionamento.
const whatsappGateway =
  config.whatsmiauUrl === undefined
    ? undefined
    : createWhatsMiauGateway({
        baseUrl: config.whatsmiauUrl,
        fetch: createGuardedFetch({
          maxRedirects: 0,
          ...(config.egressServerProxy !== undefined ? { proxy: config.egressServerProxy } : {}),
        }),
      });
const bridge = new TurnBridge(client, hub, push);
const coordinator = new SessionCoordinator(client, channel, {
  log: machineLog,
  deferRecover: true,
  onRunStarted: (run) => bridge.onRunStarted(run),
  toolsFor: (run) => toolGateway.offeredTools(run),
});
bridge.attach(coordinator);
// Browser do bot (#295): fila de Chromes, assumir e devolver e visão ao vivo. O fim do turno libera o Chrome.
const browser = new BrowserService({ client, hub, runner: channel, log: machineLog });
coordinator.subscribe((event) => {
  if (event.type === "done" || event.type === "failed" || event.type === "lost") void browser.runEnded(event.runId);
});
// Motor do WhatsApp (#291): turnos a partir das conversas, fila de envio humanizada e resumo em segundo plano.
const whatsappEngine = whatsappGateway
  ? createWhatsAppEngine({
      client,
      socket: vaultSocket,
      gateway: whatsappGateway,
      hub,
      coordinator,
      bridge,
      approvals: textApprovals,
      context: (scope, text) => new MemoryStore(client).context(scope, text),
    })
  : undefined;
const whatsappOutbox = whatsappGateway
  ? createOutbox({ client, socket: vaultSocket, gateway: whatsappGateway, hub })
  : undefined;
const whatsappDigest = whatsappGateway
  ? createWhatsAppDigest({
      client,
      socket: vaultSocket,
      hub,
      summarize: anthropicSummarizer(
        createGuardedFetch({
          maxRedirects: 0,
          ...(config.egressServerProxy !== undefined ? { proxy: config.egressServerProxy } : {}),
        }),
      ),
    })
  : undefined;
const mailOutbox = createMailOutbox({ client, socket: vaultSocket, hub, adapter: mailAdapter });
const mailPoller = createMailPoller({ client, socket: vaultSocket, hub, adapter: mailAdapter });
const usageRecorder = new UsageRecorder(client);
usageRecorder.attach(coordinator);
const judges = new TurnJudges(coordinator, passiveJudgeEvaluator, { log: machineLog });
const provisioner =
  config.machineControlSocket !== undefined
    ? unixControlProvisioner(config.machineControlSocket)
    : unavailableProvisioner;

// A página do dono só existe com a origem web configurada; sem ela, o login web fica desligado.
const web = config.webOrigin === undefined ? undefined : await loadWebAssets();
const isReady = async () => migrated && (await isDatabaseReady(client, latest));
startMaintenance(client, isReady);
const app = createApp({
  isReady,
  auth: { client, hasher: createPasswordHasher(), webOrigin: config.webOrigin },
  devices: { client, hub, webOrigin: config.webOrigin },
  vault: {
    client,
    webOrigin: config.webOrigin,
    socket: vaultSocket,
    claudeStatus: claudeStatus(config.machineControlSocket),
  },
  bots: {
    client,
    hub,
    webOrigin: config.webOrigin,
    coordinator,
    judges,
    bridge,
    provisioner,
    channelRouter,
    routerStatus: routerStatus(routerKeys, routerHealth),
  },
  claudeLogin: { client, webOrigin: config.webOrigin, login: claudeLogin(config.machineControlSocket) },
  approvals: { client, approvals, webOrigin: config.webOrigin },
  keyRequests: { client, keyRequests, webOrigin: config.webOrigin },
  push: { client, push, webOrigin: config.webOrigin },
  usage: { client, webOrigin: config.webOrigin },
  audit: { client, webOrigin: config.webOrigin },
  // Só a checagem de saúde: o servidor segue de pé com o Firecrawl fora do ar (spec M4-04).
  firecrawl: createFirecrawlHealth({ baseUrl: config.firecrawlUrl }),
  skillsGithub: { fetch: guardedFetch, vault: resolver },
  ...(web === undefined ? {} : { web }),
  whatsapp: {
    client,
    hub,
    webOrigin: config.webOrigin,
    socket: vaultSocket,
    gateway: whatsappGateway,
    webhookOrigin: whatsappWebhookOrigin(config.webOrigin, config.publicOrigin),
  },
  browser: { client, webOrigin: config.webOrigin, service: browser },
  connectors: {
    client,
    hub,
    webOrigin: config.webOrigin,
    publicOrigin: config.publicOrigin,
    socket: vaultSocket,
    fetch: connectorFetch,
    toolSync,
  },
});
// O diretório de controle é privado aos dois processos. Nunca montar essas rotas no app HTTP.
function startGitSocket(control: string) {
  const unix = `${control}.git`;
  rmSync(unix, { force: true });
  return Bun.serve({ unix, fetch: gitBackend(git, toolGateway.asToolDecider()) });
}
const gitSocket = config.machineControlSocket ? startGitSocket(config.machineControlSocket) : undefined;
// Os runners se conectam à entrada de máquina (container bots-machine); este processo é o dono do canal e o recebe
// pela ponte privada no mesmo diretório de controle (#337). Sem o diretório, nenhum runner chega a este canal.
const channelBridge = config.machineControlSocket
  ? await serveChannelBridge({
      channel,
      ...bridgePaths(config.machineControlSocket),
      log: machineLog,
    })
  : undefined;
const events = createEventSocket({ client, hub, webOrigin: config.webOrigin });
const browserView = createBrowserViewSocket({
  client,
  hub,
  webOrigin: config.webOrigin,
  tickets: browser.tickets,
  live: browser.live,
});
// O servidor escuta desde já, mas /healthz só responde 200 depois das migrações.
const server = startServer({ app, events, browserView, port: config.port, hostname: config.hostname });
log("info", "bots-server ouvindo", { port: config.port });
if (config.webOrigin === undefined) log("warn", "BOTS_WEB_ORIGIN ausente: login web desativado");

const receive = webhookListener(
  client,
  vaultSocket,
  undefined,
  cimdDocument(connectorOAuthUrls(config.webOrigin, config.publicOrigin)),
  whatsappGateway
    ? createWhatsAppWebhook({
        client,
        hub,
        gateway: whatsappGateway,
        ...(whatsappEngine ? { onMessages: whatsappEngine.onMessages } : {}),
      })
    : undefined,
);
const unix = process.env.WEBHOOK_SOCKET;
if (unix) rmSync(unix, { force: true });
const webhooks = Bun.serve({
  ...(unix ? { unix } : { hostname: "127.0.0.1", port: 3101 }),
  development: false,
  maxRequestBodySize: Math.max(MAX_BODY, WHATSAPP_MAX_BODY) + 1,
  fetch(request, server) {
    if (!migrated) return new Response(null, { status: 503 });
    return receive(
      request,
      (unix ? request.headers.get("x-gate-ip") : server.requestIP(request)?.address) ?? "unknown",
    );
  },
  error: () => new Response(null, { status: 503 }),
});
let stopScheduler: (() => Promise<void>) | undefined;
const stopWhatsApp: (() => Promise<void>)[] = [];
const stopMail: (() => Promise<void>)[] = [];
let stopApprovalSweep: (() => void) | undefined;
let stopKeyRequestSweep: (() => void) | undefined;
let stopBrowserSweep: (() => void) | undefined;

async function shutdown(signal: string): Promise<never> {
  log("info", "encerrando", { signal });
  stopApprovalSweep?.();
  stopKeyRequestSweep?.();
  stopBrowserSweep?.();
  browser.dispose();
  await webhooks.stop();
  await stopScheduler?.();
  await Promise.all(stopWhatsApp.map((stop) => stop().catch(() => {})));
  await Promise.all(stopMail.map((stop) => stop().catch(() => {})));
  judges.dispose();
  usageRecorder.dispose();
  bridge.dispose();
  await gitSocket?.stop();
  await channelBridge?.stop();
  await server.stop();
  await Promise.all([bridge.settled().catch(() => {}), usageRecorder.settled().catch(() => {})]);
  await client.close().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

for (let attempt = 1; ; attempt++) {
  try {
    const applied = await migrate(client, migrations);
    log("info", "migrações em dia", { applied: applied.length, latest });
    await coordinator.recover();
    await approvals.recover();
    await keyRequests.recover();
    stopApprovalSweep = approvals.startExpirySweep();
    stopKeyRequestSweep = keyRequests.startExpirySweep();
    // Sessões do browser de antes do reinício fecham (os runners recebem `browser.close` ao voltar).
    await browser.recover();
    stopBrowserSweep = browser.startSweep();
    migrated = true;
    stopScheduler = scheduler(client, coordinator, undefined, (error) =>
      log("error", "falha no agendador", { code: errorCode(error) }),
    ).start();
    // E-mail em `sending` ao subir: o envio pode ter saído, então nunca repete (`failed` com `uncertain`).
    await mailOutbox.recover();
    stopMail.push(mailOutbox.start(), mailPoller.start());
    if (whatsappOutbox && whatsappEngine && whatsappDigest) {
      // Envios presos em `sending` (o processo caiu no meio) nunca são repetidos: ficam `failed` com `uncertain`.
      await whatsappOutbox.recover();
      stopWhatsApp.push(whatsappOutbox.start(), whatsappEngine.start(), whatsappDigest.start());
    }
    break;
  } catch (err) {
    // Só falha de conexão melhora esperando; migração alterada ou SQL inválido, não.
    if (!isTransient(err) || attempt >= MIGRATE_ATTEMPTS) {
      log("error", "migração falhou", { code: errorCode(err) });
      if (err instanceof MigrationError) log("error", err.message);
      await client.close().catch(() => {});
      process.exit(1);
    }
    log("warn", "banco indisponível, tentando de novo", { attempt, code: errorCode(err) });
    await Bun.sleep(RETRY_MS);
  }
}
