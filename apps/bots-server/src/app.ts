import { Hono } from "hono";
import { createSuggestionRoutes } from "./ade-suggestions/routes.ts";
import { type ApprovalRoutesDeps, createApprovalRoutes } from "./approvals/routes.ts";
import { type AuditRoutesDeps, createAuditRoutes } from "./audit/routes.ts";
import { type AuthDeps, type AuthEnv, createAuthRoutes } from "./auth/routes.ts";
import { createBoardRoutes } from "./board/routes.ts";
import { type ClaudeLoginDeps, createClaudeLoginRoutes } from "./bots/login.ts";
import { type BotsDeps, createBotsRoutes } from "./bots/routes.ts";
import { type BrowserDeps, createBrowserRoutes, noteToDm } from "./browser/routes.ts";
import { createChannelRoutes } from "./channels/routes.ts";
import { type ConnectorDeps, createConnectorRoutes } from "./connectors/routes.ts";
import { createDecisionRoutes } from "./decisions/routes.ts";
import { createDeviceRoutes, type DeviceDeps } from "./devices/routes.ts";
import type { FirecrawlHealth } from "./firecrawl/health.ts";
import { createFirecrawlRoutes } from "./firecrawl/routes.ts";
import type { GitDeps } from "./git/access.ts";
import { createGitRoutes } from "./git/routes.ts";
import { createHandoffRoutes } from "./handoffs/routes.ts";
import { fail } from "./http.ts";
import { createKeyRequestRoutes, type KeyRequestRoutesDeps } from "./key-requests/routes.ts";
import { CredentialStore } from "./machine/credentials.ts";
import { createMailRoutes, type MailDeps } from "./mail/routes.ts";
import { createProjectsRoutes, type ProjectsDeps } from "./projects/routes.ts";
import { createPushRoutes, type PushRoutesDeps } from "./push/routes.ts";
import { createRoutineRoutes } from "./routines/routes.ts";
import { createSearchRoutes } from "./search/routes.ts";
import { createSkillRoutes, type SkillGithubDeps } from "./skills/routes.ts";
import { createGrantRoutes } from "./tools/grants.ts";
import { createUsageRoutes, type UsageRoutesDeps } from "./usage/routes.ts";
import { vaultResolver } from "./vault/resolve.ts";
import { createVaultRoutes, type VaultDeps } from "./vault/routes.ts";
import type { WebAssets } from "./web/assets.ts";
import { createWebRoutes } from "./web/page.ts";
import { createPwaRoutes } from "./web/pwa.ts";
import { createWhatsAppAccountRoutes, type WhatsAppAccountDeps } from "./whatsapp/account.ts";
import { createWhatsAppRoutes } from "./whatsapp/routes.ts";

export interface AppDeps {
  /** Verdadeiro só depois das migrações e com o banco saudável. */
  isReady: () => Promise<boolean>;
  /** Login e logout do dono em `/api/v1/session`. Sem isso, só `/healthz` existe. */
  auth?: AuthDeps;
  /** Pareamento, dispositivos e tickets de eventos (#159). */
  devices?: DeviceDeps;
  /** Bots, DMs, mensagens e execuções (#168). */
  bots?: BotsDeps;
  /** Projetos de bots e memória compartilhada (#243). */
  projects?: ProjectsDeps;
  boardGit?: GitDeps;
  /** Importação de skills pelo GitHub (#305): saída protegida e cofre. Sem isso, a rota responde `unavailable`. */
  skillsGithub?: SkillGithubDeps;
  /** Aprovações de ferramentas (#175). */
  approvals?: ApprovalRoutesDeps;
  /** Pedidos de chave para `secret.use` (#224). */
  keyRequests?: KeyRequestRoutesDeps;
  /** Web Push por dispositivo (#184). */
  push?: PushRoutesDeps;
  vault?: VaultDeps;
  /** Uso consolidado de modelos (#188). */
  usage?: UsageRoutesDeps;
  /** Consulta e integridade da trilha de auditoria (#188). */
  audit?: AuditRoutesDeps;
  /** Saúde do Firecrawl self-host para `GET /integrations/firecrawl` (#293). */
  firecrawl?: FirecrawlHealth;
  /** Página web do dono (#160): login, QR e código, aparelhos. Só com o login web configurado. */
  web?: WebAssets;
  /** Conectores MCP por projeto, OAuth e chave de API (#283). */
  connectors?: ConnectorDeps;
  /** Conta do WhatsApp, pareamento e leitura de conversas (#290). */
  whatsapp?: WhatsAppAccountDeps;
  /** Contas de e-mail IMAP/SMTP e acesso dos bots (#286). Ausente: as mesmas dependências dos conectores. */
  mail?: MailDeps;
  /** Browser do bot: sessões, assumir e devolver, perfil e tickets da visão ao vivo (#295). */
  browser?: Omit<BrowserDeps, "deliverNote">;
  /** Login do Claude Code de cada bot pelo app (#350). */
  claudeLogin?: ClaudeLoginDeps;
}

/** App HTTP do ingresso privado: `/healthz` e as rotas de `/api/v1`. */
export function createApp(deps: AppDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.use(async (c, next) => {
    await next();
    if (!c.req.path.startsWith("/bots/assets/") || !c.res.headers.has("Cache-Control"))
      c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
  });

  app.get("/healthz", async (c) => {
    const ready = await deps.isReady().catch(() => false);
    return c.json({ ready }, ready ? 200 : 503);
  });

  if (deps.auth !== undefined) app.route("/api/v1", createAuthRoutes(deps.auth));
  if (deps.devices !== undefined) app.route("/api/v1", createDeviceRoutes(deps.devices));
  if (deps.devices) app.route("/api/v1", createRoutineRoutes(deps.devices, deps.vault?.socket));
  if (deps.devices) app.route("/api/v1", createDecisionRoutes(deps.devices, deps.bots?.embeddings));
  if (deps.devices) app.route("/api/v1", createGitRoutes(deps.devices));
  if (deps.devices) app.route("/api/v1", createGrantRoutes(deps.devices));
  if (deps.devices) app.route("/api/v1", createWhatsAppRoutes(deps.devices));
  if (deps.devices) app.route("/api/v1", createSuggestionRoutes(deps.devices));
  if (deps.devices) app.route("/api/v1", createSearchRoutes(deps.devices));
  if (deps.devices)
    app.route(
      "/api/v1",
      createSkillRoutes({ ...deps.devices, ...(deps.skillsGithub ? { github: deps.skillsGithub } : {}) }),
    );
  if (deps.devices && deps.firecrawl) app.route("/api/v1", createFirecrawlRoutes(deps.devices, deps.firecrawl));
  const messages = deps.bots ? createBotsRoutes(deps.bots) : undefined;
  const projects = deps.projects ?? deps.devices;
  if (projects) {
    const git =
      deps.boardGit ??
      (deps.vault
        ? {
            sql: projects.client,
            vault: vaultResolver(projects.client, deps.vault.socket, new CredentialStore()),
            github: fetch,
          }
        : undefined);
    app.route("/api/v1", createBoardRoutes(projects, git, messages));
  }
  if (deps.projects !== undefined) {
    app.route("/api/v1", createProjectsRoutes(deps.projects));
  } else if (deps.devices !== undefined) {
    app.route(
      "/api/v1",
      createProjectsRoutes({
        client: deps.devices.client,
        webOrigin: deps.devices.webOrigin,
        hub: deps.devices.hub,
        ...(deps.bots?.coordinator ? { coordinator: deps.bots.coordinator } : {}),
      }),
    );
  }
  if (deps.claudeLogin !== undefined) app.route("/api/v1", createClaudeLoginRoutes(deps.claudeLogin));
  if (deps.bots !== undefined) {
    if (messages) app.route("/api/v1", messages);
    app.route("/api/v1", createHandoffRoutes(deps.bots));
    // Canais com vários bots (#301).
    app.route("/api/v1", createChannelRoutes(deps.bots));
  }
  if (deps.browser) {
    // A nota da devolução entra na DM pela rota de mensagens, quando os bots estão montados.
    const deliverNote = messages && deps.bots ? noteToDm(messages, deps.bots.client) : undefined;
    app.route("/api/v1", createBrowserRoutes({ ...deps.browser, ...(deliverNote ? { deliverNote } : {}) }));
  }
  if (deps.approvals !== undefined) app.route("/api/v1", createApprovalRoutes(deps.approvals));
  if (deps.keyRequests !== undefined) app.route("/api/v1", createKeyRequestRoutes(deps.keyRequests));
  if (deps.push !== undefined) app.route("/api/v1", createPushRoutes(deps.push));
  if (deps.vault) app.route("/api/v1", createVaultRoutes(deps.vault));
  if (deps.usage !== undefined) app.route("/api/v1", createUsageRoutes(deps.usage));
  if (deps.audit !== undefined) app.route("/api/v1", createAuditRoutes(deps.audit));
  if (deps.connectors) app.route("/api/v1", createConnectorRoutes(deps.connectors));
  if (deps.whatsapp) app.route("/api/v1", createWhatsAppAccountRoutes(deps.whatsapp));
  const mail =
    deps.mail ??
    (deps.connectors
      ? {
          client: deps.connectors.client,
          webOrigin: deps.connectors.webOrigin,
          socket: deps.connectors.socket,
          ...(deps.connectors.hub ? { hub: deps.connectors.hub } : {}),
        }
      : undefined);
  if (mail) app.route("/api/v1", createMailRoutes(mail));
  if (deps.web !== undefined && deps.auth !== undefined) app.route("/", createWebRoutes(deps.web));

  if (deps.web && deps.auth?.webOrigin) app.route("/", createPwaRoutes(deps.auth.webOrigin));

  app.notFound((c) => fail(c, "not_found"));
  app.onError((_err, c) => fail(c, "unavailable"));

  return app;
}
