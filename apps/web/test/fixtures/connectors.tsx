import type { BotProject, Connector, ConnectorTool } from "@disruptive/contracts";
import type { BotsApiRequest, BotsApiResponse } from "@disruptive/desktop";
import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { BotPermissions } from "../../src/bots/BotPermissions.tsx";
import { Connectors } from "../../src/bots/connectors/ConnectorsPage.tsx";
import { createBotsApi } from "../../src/lib/bots/api.ts";
import { BotProjectsProvider, createBotProjectsController } from "../../src/lib/bots/projects.ts";
import { BotRosterProvider, createBotRosterController } from "../../src/lib/bots/roster.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import { createUiMode, UI_MODE_STORAGE_KEY, UiModeProvider } from "../../src/lib/prefs/uiMode.ts";
import { BOT_DEPLOY, BOT_TESS } from "./bots-form.tsx";

export const PROJECT_ID = "b0b0b0b0-0000-4000-8000-000000000001";
export const NOW = "2026-12-16T10:00:00.000Z";
export const cid = (n: number) => `c0c00000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const tid = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const PROJECT: BotProject = {
  id: PROJECT_ID,
  name: "Loja",
  description: "",
  context: "",
  personal: false,
  botIds: [BOT_TESS.id, BOT_DEPLOY.id],
  repos: [],
  updatedAt: NOW,
};

export function connector(n: number, name: string, extra: Partial<Connector> = {}): Connector {
  return {
    id: cid(n),
    projectId: PROJECT_ID,
    name,
    slug: name.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-"),
    url: `https://mcp.${name.toLowerCase()}.example/mcp`,
    transport: "streamable_http",
    authKind: "oauth",
    state: "ok",
    toolCount: 2,
    version: 1,
    updatedAt: NOW,
    ...extra,
  };
}

export function tool(n: number, connectorSlug: string, remoteName: string, extra: Partial<ConnectorTool> = {}) {
  return {
    id: tid(n),
    name: `mcp.${connectorSlug}.${remoteName}`,
    remoteName,
    description: "",
    inputSchema: { type: "object" },
    hints: {},
    decision: "ask",
    changedSinceApproval: false,
    version: 1,
    updatedAt: NOW,
    ...extra,
  } satisfies ConnectorTool;
}

/**
 * Servidor falso das rotas de conectores e concessões, com as regras do contrato: versão conferida no PATCH e no
 * PUT (409), `Idempotency-Key` em toda mutação, DELETE tirando o conector da lista.
 */
export function connectorServer(
  options: {
    readonly connectors?: Connector[];
    readonly tools?: Record<string, ConnectorTool[]>;
    readonly grants?: Record<string, { rules: string[]; version: number }>;
  } = {},
) {
  const calls: BotsApiRequest[] = [];
  const state = {
    connectors: [...(options.connectors ?? [])],
    tools: { ...(options.tools ?? {}) } as Record<string, ConnectorTool[]>,
    grants: { ...(options.grants ?? {}) } as Record<string, { rules: string[]; version: number }>,
    fail: undefined as ((request: BotsApiRequest) => unknown) | undefined,
    created: undefined as { next: "ready" | "authorize" | "api_key"; authKind: Connector["authKind"] } | undefined,
  };
  let next = 50;
  const transport = async (request: BotsApiRequest): Promise<BotsApiResponse> => {
    calls.push(request);
    if (request.method !== "GET" && request.idempotencyKey === undefined) throw { code: "invalid_input" };
    const failure = state.fail?.(request);
    if (failure !== undefined) throw failure;
    const url = new URL(`http://vps${request.path}`);
    const parts = url.pathname.split("/").filter(Boolean);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const ok = (value: unknown, status = 200) => ({ status, body: value });
    if (request.method === "GET" && parts[0] === "projects" && parts[2] === "connectors")
      return ok({ items: state.connectors, nextCursor: null });
    if (request.method === "GET" && parts[0] === "connector-presets")
      return ok({
        items: [
          {
            id: "executor",
            name: "Executor.sh",
            url: "https://executor.sh/mcp",
            description: "Ferramentas do Executor.sh",
            homepage: "https://executor.sh",
          },
        ],
      });
    if (request.method === "POST" && parts[2] === "connectors") {
      const plan = state.created ?? { next: "ready", authKind: "none" };
      const created = connector(next++, body.name as string, {
        url: body.url as string,
        authKind: plan.authKind,
        state: plan.next === "ready" ? "ok" : "pending_auth",
        toolCount: 0,
      });
      state.connectors.push(created);
      return ok({ connector: created, next: plan.next }, 201);
    }
    if (parts[0] === "connectors" && parts[1] !== undefined) {
      const current = state.connectors.find((item) => item.id === parts[1]);
      if (current === undefined) throw { code: "not_found" };
      if (request.method === "GET" && parts.length === 2) return ok(current);
      if (request.method === "GET" && parts[2] === "tools")
        return ok({ items: state.tools[current.id] ?? [], nextCursor: null });
      if (request.method === "POST" && parts[2] === "authorize")
        return ok({ authorizeUrl: "https://auth.example/authorize?state=abc", expiresAt: NOW });
      if (request.method === "POST" && parts[2] === "sync") return ok(current, 202);
      if (request.method === "PATCH" && parts[2] === "tools") {
        const list = state.tools[current.id] ?? [];
        const old = list.find((item) => item.id === parts[3]);
        if (old === undefined) throw { code: "not_found" };
        if (old.version !== body.version) throw { code: "conflict" };
        const updated = {
          ...old,
          decision: body.decision as ConnectorTool["decision"],
          changedSinceApproval: false,
          version: old.version + 1,
        };
        state.tools[current.id] = list.map((item) => (item.id === updated.id ? updated : item));
        return ok(updated);
      }
      if (request.method === "PATCH") {
        if (current.version !== body.version) throw { code: "conflict" };
        const updated: Connector = {
          ...current,
          state: body.enabled === false ? "disabled" : "ok",
          version: current.version + 1,
        };
        state.connectors = state.connectors.map((item) => (item.id === updated.id ? updated : item));
        return ok(updated);
      }
      if (request.method === "DELETE") {
        state.connectors = state.connectors.filter((item) => item.id !== current.id);
        return ok(null, 204);
      }
    }
    if (parts[0] === "bots" && parts[4] === "grants") {
      const key = `${parts[1]}:${parts[3]}`;
      const set = state.grants[key] ?? { rules: [], version: 0 };
      if (request.method === "GET") return ok({ ...set, updatedAt: set.version === 0 ? null : NOW });
      if (request.method === "PUT") {
        if (set.version !== body.version) throw { code: "conflict" };
        state.grants[key] = { rules: body.rules as string[], version: set.version + 1 };
        return ok({ ...state.grants[key], updatedAt: NOW });
      }
    }
    throw { code: "not_found" };
  };
  return { calls, state, transport };
}

export type Transport = (request: BotsApiRequest) => Promise<BotsApiResponse>;

function providers(children: () => import("@solidjs/web").JSX.Element, locale: Locale = "pt-BR") {
  const roster = createBotRosterController({
    api: undefined,
    initialItems: [BOT_TESS, BOT_DEPLOY],
    initialConnection: "connected",
  });
  const projects = createBotProjectsController({ api: undefined, initialItems: [PROJECT] });
  const uiMode = createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: "simple" }) });
  return (
    <I18nProvider i18n={createI18n({ locale })}>
      <UiModeProvider controller={uiMode}>
        <BotRosterProvider controller={roster}>
          <BotProjectsProvider controller={projects}>{children()}</BotProjectsProvider>
        </BotRosterProvider>
      </UiModeProvider>
    </I18nProvider>
  );
}

/** A tela de Conectores com o transporte dado, os eventos ao vivo controláveis e as URLs abertas registradas. */
export function mountConnectors(transport: Transport, locale: Locale = "pt-BR") {
  const api = createBotsApi(transport);
  const listeners = new Set<(frame: unknown) => void>();
  const opened: string[] = [];
  const visited: string[] = [];
  const view = mount(() =>
    providers(
      () => (
        <Connectors
          projectId={PROJECT_ID}
          api={api.connectors}
          grants={api.grants}
          listen={(listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          }}
          navigate={(path) => visited.push(path)}
          openUrl={(url) => opened.push(url)}
        />
      ),
      locale,
    ),
  );
  const emit = (frame: unknown) => {
    for (const listener of listeners) listener(frame);
  };
  return { ...view, emit, opened, visited };
}

/** A seção Conectores da tela do bot. */
export function mountBotPermissions(botId: string, transport: Transport) {
  const api = createBotsApi(transport);
  return mount(() => providers(() => <BotPermissions botId={botId} connectors={api.connectors} grants={api.grants} />));
}
