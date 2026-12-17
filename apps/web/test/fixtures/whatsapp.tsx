import type {
  BotProject,
  WhatsAppAccount,
  WhatsAppChat,
  WhatsAppChatScope,
  WhatsAppDefault,
  WhatsAppLink,
  WhatsAppMessage,
} from "@disruptive/contracts";
import type { BotsApiRequest, BotsApiResponse } from "@disruptive/desktop";
import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { WhatsApp } from "../../src/bots/whatsapp/WhatsAppPage.tsx";
import { createBotsApi } from "../../src/lib/bots/api.ts";
import { createDecisionsController, type DecisionItem, DecisionsProvider } from "../../src/lib/bots/decisions.ts";
import { BotProjectsProvider, createBotProjectsController } from "../../src/lib/bots/projects.ts";
import { BotRosterProvider, createBotRosterController } from "../../src/lib/bots/roster.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import { createUiMode, UI_MODE_STORAGE_KEY, UiModeProvider } from "../../src/lib/prefs/uiMode.ts";
import { BOT_DEPLOY, BOT_TESS } from "./bots-form.tsx";

export const PROJECT_ID = "b0b0b0b0-0000-4000-8000-000000000001";
export const ACCOUNT_ID = "acc00000-0000-4000-8000-000000000001";
export const NOW = "2026-12-16T10:00:00.000Z";
export const chatId = (n: number) => `c4a70000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const msgId = (n: number) => `3e550000-0000-4000-8000-${String(n).padStart(12, "0")}`;
/** PNG mínimo (1 × 1) em base64, como o gateway manda. */
export const QR_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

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

export function account(state: WhatsAppAccount["state"], extra: Partial<WhatsAppAccount> = {}): WhatsAppAccount {
  return { id: ACCOUNT_ID, state, version: 1, ...extra };
}

export function chat(n: number, name: string, extra: Partial<WhatsAppChat> = {}): WhatsAppChat {
  return { id: chatId(n), kind: "direct", name, ownerOnly: false, lastMessageAt: NOW, ...extra };
}

export function message(n: number, text: string, extra: Partial<WhatsAppMessage> = {}): WhatsAppMessage {
  return {
    id: msgId(n),
    fromMe: false,
    senderName: "Ana",
    kind: "text",
    text,
    sentAt: `2026-12-16T09:${String(n).padStart(2, "0")}:00.000Z`,
    untrusted: true,
    source: "whatsapp",
    ...extra,
  };
}

export function scope(botId: string, level: WhatsAppChatScope["level"], version = 0): WhatsAppChatScope {
  return { botId, projectId: PROJECT_ID, level, version };
}

/**
 * Servidor falso das rotas do WhatsApp, com as regras do contrato: `Idempotency-Key` em toda mutação, `version`
 * conferida nos PUT de nível e padrão (409), um só bot `auto` por conversa (409) e o 404 sem conta.
 */
export function whatsappServer(
  options: {
    readonly account?: WhatsAppAccount;
    readonly chats?: WhatsAppChat[];
    readonly messages?: Record<string, WhatsAppMessage[]>;
    readonly scopes?: Record<string, WhatsAppChatScope[]>;
    readonly defaults?: Record<string, WhatsAppDefault[]>;
    readonly links?: WhatsAppLink[];
  } = {},
) {
  const calls: BotsApiRequest[] = [];
  const state = {
    account: options.account as WhatsAppAccount | undefined,
    chats: [...(options.chats ?? [])],
    messages: { ...(options.messages ?? {}) } as Record<string, WhatsAppMessage[]>,
    scopes: { ...(options.scopes ?? {}) } as Record<string, WhatsAppChatScope[]>,
    defaults: { ...(options.defaults ?? {}) } as Record<string, WhatsAppDefault[]>,
    links: [...(options.links ?? [])],
    fail: undefined as ((request: BotsApiRequest) => unknown) | undefined,
  };
  const transport = async (request: BotsApiRequest): Promise<BotsApiResponse> => {
    calls.push(request);
    if (request.method !== "GET" && request.idempotencyKey === undefined) throw { code: "invalid_input" };
    const failure = state.fail?.(request);
    if (failure !== undefined) throw failure;
    const url = new URL(`http://vps${request.path}`);
    const parts = url.pathname.split("/").filter(Boolean);
    const body = (request.body ?? {}) as Record<string, unknown>;
    const ok = (value: unknown, status = 200) => ({ status, body: value });
    if (request.method === "POST" && request.path === "/secrets")
      return ok({ id: "5ec00000-0000-4000-8000-000000000001" }, 201);
    if (parts[0] === "whatsapp" && parts[1] === "account") {
      if (parts.length === 2 && request.method === "GET") {
        if (state.account === undefined) throw { code: "not_found" };
        return ok(state.account);
      }
      if (parts.length === 2 && request.method === "POST") {
        if (state.account !== undefined) throw { code: "conflict" };
        state.account = account("pending_qr");
        return ok(state.account, 201);
      }
      if (parts.length === 2 && request.method === "DELETE") {
        state.account = undefined;
        return ok(null, 204);
      }
      if (parts[2] === "pairing-code" || parts[2] === "rotate-webhook") return ok(null, 204);
    }
    if (parts[0] === "whatsapp" && parts[1] === "chats" && parts.length === 2) {
      const query = (url.searchParams.get("query") ?? "").toLowerCase();
      return ok({
        items: state.chats.filter((item) => query === "" || item.name.toLowerCase().includes(query)),
        nextCursor: null,
      });
    }
    if (parts[0] === "whatsapp" && parts[1] === "chats" && parts[3] === "messages")
      return ok({ items: state.messages[parts[2] as string] ?? [], nextCursor: null });
    if (parts[0] === "whatsapp" && parts[1] === "chats" && parts[3] === "scopes") {
      const id = parts[2] as string;
      const list = state.scopes[id] ?? [];
      if (request.method === "GET") return ok(list);
      const current = list.find((item) => item.botId === parts[4] && item.projectId === body.projectId);
      if (current === undefined) throw { code: "not_found" };
      if (current.version !== body.version) throw { code: "conflict" };
      if (body.level === "auto" && list.some((item) => item.botId !== current.botId && item.level === "auto"))
        throw { code: "conflict" };
      const updated = { ...current, level: body.level as WhatsAppChatScope["level"], version: current.version + 1 };
      state.scopes[id] = list.map((item) => (item === current ? updated : item));
      return ok(updated);
    }
    if (parts[0] === "bots" && parts[2] === "whatsapp-defaults") {
      const botId = parts[1] as string;
      const list = state.defaults[botId] ?? [];
      if (request.method === "GET") return ok(list);
      const current = list.find((item) => item.projectId === parts[3]);
      if (current === undefined) throw { code: "not_found" };
      if (current.version !== body.version) throw { code: "conflict" };
      const updated = { ...current, level: body.level as WhatsAppDefault["level"], version: current.version + 1 };
      state.defaults[botId] = list.map((item) => (item === current ? updated : item));
      return ok(updated);
    }
    if (parts[0] === "whatsapp" && parts[1] === "links") {
      if (request.method === "GET") return ok(state.links);
      const [, , chat, bot] = parts as [string, string, string, string];
      if (request.method === "DELETE") {
        state.links = state.links.filter((item) => !(item.chatId === chat && item.botId === bot));
        return ok(null, 204);
      }
      const target = state.chats.find((item) => item.id === chat);
      if (target === undefined || (target.kind !== "self" && !(target.kind === "group" && target.ownerOnly)))
        throw { code: "conflict" };
      if (target.kind === "group" && state.links.some((item) => item.chatId === chat && item.botId !== bot))
        throw { code: "conflict" };
      const created: WhatsAppLink = {
        chatId: chat,
        botId: bot,
        projectId: body.projectId as string,
        chatKind: target.kind === "self" ? "self" : "group",
        createdAt: NOW,
      };
      state.links = [...state.links.filter((item) => !(item.chatId === chat && item.botId === bot)), created];
      return ok(created);
    }
    throw { code: "not_found" };
  };
  return { calls, state, transport };
}

export type Transport = (request: BotsApiRequest) => Promise<BotsApiResponse>;

/** O tile com o transporte dado, os eventos ao vivo controláveis, um QR que vence rápido e a busca sem espera. */
export function mountWhatsApp(
  transport: Transport,
  options: {
    readonly locale?: Locale;
    readonly pairingTtlMs?: number;
    readonly drafts?: DecisionItem[];
    readonly mode?: "simple" | "advanced";
  } = {},
) {
  const api = createBotsApi(transport);
  const listeners = new Set<(frame: unknown) => void>();
  const visited: string[] = [];
  const roster = createBotRosterController({
    api: undefined,
    initialItems: [BOT_TESS, BOT_DEPLOY],
    initialConnection: "connected",
  });
  const projects = createBotProjectsController({ api: undefined, initialItems: [PROJECT] });
  const uiMode = createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: options.mode ?? "simple" }) });
  const decisions = createDecisionsController({
    api: undefined,
    online: () => true,
    initialItems: options.drafts ?? [],
  });
  const view = mount(() => (
    <I18nProvider i18n={createI18n({ locale: options.locale ?? "pt-BR" })}>
      <UiModeProvider controller={uiMode}>
        <BotRosterProvider controller={roster}>
          <BotProjectsProvider controller={projects}>
            <DecisionsProvider controller={decisions}>
              <WhatsApp
                api={api.whatsapp}
                listen={(listener) => {
                  listeners.add(listener);
                  return () => listeners.delete(listener);
                }}
                navigate={(path) => visited.push(path)}
                pairingTtlMs={options.pairingTtlMs}
                searchDelayMs={0}
              />
            </DecisionsProvider>
          </BotProjectsProvider>
        </BotRosterProvider>
      </UiModeProvider>
    </I18nProvider>
  ));
  const emit = (frame: unknown) => {
    for (const listener of listeners) listener(frame);
  };
  return { ...view, emit, visited };
}
