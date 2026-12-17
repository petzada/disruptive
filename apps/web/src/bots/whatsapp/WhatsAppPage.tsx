/**
 * Tile WhatsApp em Ferramentas (spec M4-03 [4.3.4]), em `/whatsapp`. Sem tela própria no design: montado com o
 * cabeçalho das telas de bots, o cartão (`guide-cartao.html`), as abas (`guide-abas.html`), as linhas de bot e o
 * vazio, e registrado no `DESIGN.md`.
 *
 * - Conta: sem conta, cola a chave do WhatsMiau (vai ao cofre); esperando, mostra o QR ou o código de pareamento
 *   (só do evento ao vivo, 60 s em memória); conectado, o número, o histórico e Desconectar (dois passos).
 * - Abas: Conversas (lista com busca e a conversa aberta, só leitura, com o nível de cada bot), Padrão por bot e
 *   Falar com os bots (ligações do dono). Rascunhos de resposta esperando você aparecem acima das abas.
 * - Ao vivo: `whatsapp.changed` muda o estado (e traz o QR), `whatsapp-chat.changed` recarrega a lista e a conversa
 *   aberta, `resync` recarrega tudo.
 * - Tudo que vem do WhatsApp (nomes, mensagens) é conteúdo externo: só texto.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, type IconName, Spinner, TabPanel, Tabs } from "@disruptive/ui";
import { useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import {
  createEffect,
  createMemo,
  createStore,
  createUniqueId,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  useContext,
} from "solid-js";

import { InboxContext } from "../../lib/bots/conversation.ts";
import { type DecisionItem, isDecisionPending, useDecisions } from "../../lib/bots/decisions.ts";
import { type BotProject, useBotProjects } from "../../lib/bots/projects.ts";
import { useBotRoster } from "../../lib/bots/roster.ts";
import {
  type AccountView,
  accountView,
  formatPairingCode,
  isOwnerChat,
  mergeById,
  ownerNumber,
  PAIRING_TTL_MS,
  qrImageSource,
  type WhatsAppAccount,
  type WhatsAppApi,
  type WhatsAppChat,
  type WhatsAppChatScope,
  type WhatsAppDefault,
  type WhatsAppDefaultLevel,
  type WhatsAppLevel,
  type WhatsAppLink,
  type WhatsAppMessage,
  whatsappEvent,
  whatsappFailure,
} from "../../lib/bots/whatsapp.ts";
import { useUiMode } from "../../lib/prefs/uiMode.ts";
import { UiModeSwitch } from "../../shell/UiModeSwitch.tsx";
import { DecisionCard } from "../DecisionCard.tsx";
import { ChatList, chatLabel } from "./ChatList.tsx";
import { ChatView, type LoadStatus } from "./ChatView.tsx";
import { DefaultLevels } from "./DefaultLevels.tsx";
import { ChatLinks, type LinkBot, OwnerLinks } from "./OwnerLinks.tsx";
import { type PairingBusy, PairingCard } from "./PairingCard.tsx";
import "../../settings/settings.css";
import "./whatsapp.css";

export const WHATSAPP_PATH = "/whatsapp";

/** A rota. A API e os eventos vêm do contexto da DM (os mesmos de Conectores e Rotinas). */
export function WhatsAppPage(): JSX.Element {
  const navigate = useNavigate();
  const inbox = useContext(InboxContext);
  return <WhatsApp api={inbox?.api?.whatsapp} listen={inbox?.listen} navigate={(path) => navigate(path)} />;
}

export interface WhatsAppProps {
  readonly api: WhatsAppApi | undefined;
  /** Quadros ao vivo do servidor. Devolve o cancelamento. */
  readonly listen?: ((listener: (frame: unknown) => void) => () => void) | undefined;
  readonly navigate: (path: string) => void;
  /** Quanto o QR e o código valem (os testes encurtam). */
  readonly pairingTtlMs?: number | undefined;
  /** Espera da busca enquanto se digita (os testes zeram). */
  readonly searchDelayMs?: number | undefined;
}

type Tab = "chats" | "defaults" | "links";

interface PageState {
  status: "loading" | "ready" | "failed" | "offline";
  account: WhatsAppAccount | undefined;
  busy: PairingBusy | "remove" | "rotate" | undefined;
  error: TranslationKey | undefined;
  /** O QR e o código ficam só aqui, em memória, até `expiresAt`. */
  pairing: { qr: string | undefined; code: string | undefined; expiresAt: number } | undefined;
  expired: boolean;
  nowMs: number;
  confirmRemove: boolean;
  notice: TranslationKey | undefined;
  tab: Tab;
  query: string;
  chats: WhatsAppChat[];
  chatsStatus: LoadStatus;
  chatsCursor: string | null;
  loadingMore: boolean;
  selectedId: string | undefined;
  messages: WhatsAppMessage[];
  messagesStatus: LoadStatus;
  messagesCursor: string | null;
  loadingOlder: boolean;
  scopes: WhatsAppChatScope[];
  scopesStatus: LoadStatus;
  scopeBusy: string | undefined;
  chatNotice: TranslationKey | undefined;
  links: WhatsAppLink[];
  linksStatus: LoadStatus;
  linkBusy: string | undefined;
  defaults: Record<string, WhatsAppDefault[] | undefined>;
  defaultsStatus: Record<string, LoadStatus | undefined>;
  defaultBusy: string | undefined;
  defaultsNotice: TranslationKey | undefined;
}

const STATE_ICON: Readonly<Record<AccountView, IconName>> = {
  none: "plug-x",
  pending_qr: "qrcode",
  connecting: "clock-hour-4",
  connected: "circle-check",
  logged_out: "alert-circle",
  error: "alert-circle",
};

const STATE_TONE: Readonly<Record<AccountView, string>> = {
  none: "off",
  pending_qr: "wait",
  connecting: "wait",
  connected: "ok",
  logged_out: "err",
  error: "err",
};

/** O estado da conta em palavras e ícone: a cor nunca é o único sinal. */
export function AccountStateLabel(props: { readonly view: AccountView }): JSX.Element {
  const i18n = useI18n();
  return (
    <span class={["cn-state", "wa-state", STATE_TONE[props.view]]} data-state={props.view}>
      <Icon name={STATE_ICON[props.view]} />
      {i18n.t(`whatsapp.state.${props.view}` as TranslationKey)}
    </span>
  );
}

function errorKey(cause: unknown, fallback: TranslationKey): TranslationKey {
  switch (whatsappFailure(cause).kind) {
    case "offline":
      return "whatsapp.errors.offline";
    case "unavailable":
      return "whatsapp.errors.unavailable";
    case "conflict":
      return "whatsapp.errors.conflict";
    case "invalid":
      return "whatsapp.errors.invalid";
    default:
      return fallback;
  }
}

export function WhatsApp(props: WhatsAppProps): JSX.Element {
  const i18n = useI18n();
  const uiMode = useUiMode();
  const roster = useBotRoster();
  const projects = useBotProjects();
  const decisions = useDecisions();
  const ids = createUniqueId();
  const panelId = `wa-chat-${ids}`;
  const titleId = `wa-chat-title-${ids}`;
  const ttl = () => props.pairingTtlMs ?? PAIRING_TTL_MS;

  const [state, setState] = createStore<PageState>({
    status: "loading",
    account: undefined,
    busy: undefined,
    error: undefined,
    pairing: undefined,
    expired: false,
    nowMs: Date.now(),
    confirmRemove: false,
    notice: undefined,
    tab: "chats",
    query: "",
    chats: [],
    chatsStatus: "loading",
    chatsCursor: null,
    loadingMore: false,
    selectedId: undefined,
    messages: [],
    messagesStatus: "loading",
    messagesCursor: null,
    loadingOlder: false,
    scopes: [],
    scopesStatus: "loading",
    scopeBusy: undefined,
    chatNotice: undefined,
    links: [],
    linksStatus: "loading",
    linkBusy: undefined,
    defaults: {},
    defaultsStatus: {},
    defaultBusy: undefined,
    defaultsNotice: undefined,
  });

  const view = createMemo<AccountView>(() => accountView(state.account));
  const connected = createMemo(() => view() === "connected");
  const selected = createMemo(() => state.chats.find((chat) => chat.id === state.selectedId));

  // -------------------------------------------------------------------------------------------------------------
  // QR e código: só em memória, com prazo. Nunca vão para log, armazenamento ou URL.

  let ticker: ReturnType<typeof setInterval> | undefined;
  const stopTicker = () => {
    if (ticker !== undefined) clearInterval(ticker);
    ticker = undefined;
  };
  const tick = () => {
    const now = Date.now();
    setState((draft) => {
      draft.nowMs = now;
      if (draft.pairing !== undefined && now >= draft.pairing.expiresAt) {
        draft.pairing = undefined;
        draft.expired = true;
      }
    });
    if (state.pairing === undefined) stopTicker();
  };
  const showPairing = (qr: string | undefined, code: string | undefined) => {
    const image = qrImageSource(qr);
    const formatted = formatPairingCode(code);
    if (image === undefined && formatted === undefined) return;
    const now = Date.now();
    setState((draft) => {
      draft.pairing = {
        qr: image ?? draft.pairing?.qr,
        code: formatted ?? draft.pairing?.code,
        expiresAt: now + ttl(),
      };
      draft.expired = false;
      draft.nowMs = now;
    });
    stopTicker();
    ticker = setInterval(tick, Math.min(1000, ttl()));
  };
  const clearPairing = () => {
    stopTicker();
    setState((draft) => {
      draft.pairing = undefined;
      draft.expired = false;
    });
  };
  const secondsLeft = () => {
    const pairing = state.pairing;
    if (pairing === undefined) return undefined;
    return Math.max(1, Math.ceil((pairing.expiresAt - state.nowMs) / 1000));
  };

  // -------------------------------------------------------------------------------------------------------------
  // Conta

  let accountRequest = 0;
  async function loadAccount() {
    const api = props.api;
    if (api === undefined) {
      setState((draft) => {
        draft.status = "offline";
      });
      return;
    }
    const mine = ++accountRequest;
    try {
      const account = await api.account();
      if (mine !== accountRequest) return;
      setState((draft) => {
        draft.account = account;
        draft.status = "ready";
      });
      if (account === undefined || account.state !== "pending_qr") clearPairing();
    } catch (cause) {
      if (mine !== accountRequest) return;
      setState((draft) => {
        draft.status = whatsappFailure(cause).kind === "offline" ? "offline" : "failed";
      });
    }
  }

  async function connect(apiKey: string) {
    const api = props.api;
    if (api === undefined || state.busy !== undefined) return;
    setState((draft) => {
      draft.busy = "connect";
      draft.error = undefined;
      draft.notice = undefined;
    });
    try {
      const account = await api.connect(apiKey, i18n.t("whatsapp.pair.secretName"));
      accountRequest++;
      setState((draft) => {
        draft.account = account;
        draft.status = "ready";
      });
    } catch (cause) {
      setState((draft) => {
        draft.error = errorKey(cause, "whatsapp.errors.connect");
      });
      if (whatsappFailure(cause).kind === "conflict") void loadAccount();
    } finally {
      setState((draft) => {
        draft.busy = undefined;
      });
    }
  }

  async function askCode(phone: string) {
    const api = props.api;
    if (api === undefined || state.busy !== undefined) return;
    setState((draft) => {
      draft.busy = "code";
      draft.error = undefined;
    });
    try {
      await api.pairingCode(phone);
    } catch (cause) {
      setState((draft) => {
        draft.error = errorKey(cause, "whatsapp.errors.code");
      });
    } finally {
      setState((draft) => {
        draft.busy = undefined;
      });
    }
  }

  async function removeAccount(kind: "restart" | "remove") {
    const api = props.api;
    if (api === undefined || state.busy !== undefined) return;
    setState((draft) => {
      draft.busy = kind;
      draft.error = undefined;
    });
    try {
      await api.remove();
      accountRequest++;
      clearPairing();
      setState((draft) => {
        draft.account = undefined;
        draft.confirmRemove = false;
        draft.selectedId = undefined;
        draft.chats = [];
        draft.links = [];
        draft.notice = kind === "remove" ? "whatsapp.account.removed" : undefined;
      });
    } catch (cause) {
      setState((draft) => {
        draft.error = errorKey(cause, "whatsapp.errors.remove");
        draft.confirmRemove = false;
      });
      void loadAccount();
    } finally {
      setState((draft) => {
        draft.busy = undefined;
      });
    }
  }

  async function rotate() {
    const api = props.api;
    if (api === undefined || state.busy !== undefined) return;
    setState((draft) => {
      draft.busy = "rotate";
      draft.error = undefined;
      draft.notice = undefined;
    });
    try {
      await api.rotateWebhook();
      setState((draft) => {
        draft.notice = "whatsapp.account.rotated";
      });
    } catch (cause) {
      setState((draft) => {
        draft.error = errorKey(cause, "whatsapp.errors.rotate");
      });
    } finally {
      setState((draft) => {
        draft.busy = undefined;
      });
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Conversas e mensagens

  let chatsRequest = 0;
  async function loadChats(more = false) {
    const api = props.api;
    if (api === undefined) return;
    const mine = ++chatsRequest;
    const cursor = more ? (state.chatsCursor ?? undefined) : undefined;
    if (more && cursor === undefined) return;
    setState((draft) => {
      if (more) draft.loadingMore = true;
      else if (draft.chats.length === 0) draft.chatsStatus = "loading";
    });
    try {
      const page = await api.chats(state.query, cursor);
      if (mine !== chatsRequest) return;
      setState((draft) => {
        draft.chats = more ? mergeById(draft.chats, page.items) : [...page.items];
        draft.chatsCursor = page.nextCursor;
        draft.chatsStatus = "ready";
        draft.loadingMore = false;
      });
    } catch {
      if (mine !== chatsRequest) return;
      setState((draft) => {
        draft.chatsStatus = "failed";
        draft.loadingMore = false;
      });
    }
  }

  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  const onQuery = (value: string) => {
    setState((draft) => {
      draft.query = value;
    });
    if (searchTimer !== undefined) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadChats(), props.searchDelayMs ?? 250);
  };

  let messagesRequest = 0;
  async function loadMessages(chatId: string, older = false) {
    const api = props.api;
    if (api === undefined) return;
    const cursor = older ? (state.messagesCursor ?? undefined) : undefined;
    if (older && cursor === undefined) return;
    const mine = ++messagesRequest;
    setState((draft) => {
      if (older) draft.loadingOlder = true;
      else if (draft.messages.length === 0) draft.messagesStatus = "loading";
    });
    try {
      const page = await api.messages(chatId, cursor);
      if (mine !== messagesRequest || state.selectedId !== chatId) return;
      setState((draft) => {
        if (older) {
          draft.messages = mergeById(draft.messages, page.items);
          draft.messagesCursor = page.nextCursor;
        } else {
          // A primeira página de novo: as mais novas na frente, as antigas que já estavam ficam.
          const keep = draft.messages.length > 0 && draft.messagesCursor !== null;
          draft.messages = mergeById(page.items, draft.messages);
          if (!keep || draft.messages.length === page.items.length) draft.messagesCursor = page.nextCursor;
        }
        draft.messagesStatus = "ready";
        draft.loadingOlder = false;
      });
    } catch {
      if (mine !== messagesRequest) return;
      setState((draft) => {
        draft.messagesStatus = "failed";
        draft.loadingOlder = false;
      });
    }
  }

  let scopesRequest = 0;
  async function loadScopes(chatId: string) {
    const api = props.api;
    if (api === undefined) return;
    const mine = ++scopesRequest;
    setState((draft) => {
      if (draft.scopes.length === 0) draft.scopesStatus = "loading";
    });
    try {
      const scopes = await api.scopes(chatId);
      if (mine !== scopesRequest || state.selectedId !== chatId) return;
      setState((draft) => {
        draft.scopes = [...scopes];
        draft.scopesStatus = "ready";
      });
    } catch {
      if (mine !== scopesRequest) return;
      setState((draft) => {
        draft.scopesStatus = "failed";
      });
    }
  }

  const focusTitle = () => queueMicrotask(() => document.getElementById(titleId)?.focus());
  const focusRow = (chatId: string) =>
    queueMicrotask(() => document.querySelector<HTMLButtonElement>(`.wa-chat[data-chat="${chatId}"]`)?.focus());

  const openChat = (chat: WhatsAppChat) => {
    setState((draft) => {
      draft.tab = "chats";
      draft.selectedId = chat.id;
      draft.messages = [];
      draft.messagesCursor = null;
      draft.messagesStatus = "loading";
      draft.scopes = [];
      draft.scopesStatus = "loading";
      draft.chatNotice = undefined;
    });
    void loadMessages(chat.id);
    if (!isOwnerChat(chat)) void loadScopes(chat.id);
    focusTitle();
  };
  const closeChat = () => {
    const id = state.selectedId;
    setState((draft) => {
      draft.selectedId = undefined;
    });
    if (id !== undefined) focusRow(id);
  };

  async function pickLevel(scope: WhatsAppChatScope, level: WhatsAppLevel) {
    const api = props.api;
    const chatId = state.selectedId;
    if (api === undefined || chatId === undefined || state.scopeBusy !== undefined) return;
    const key = `${scope.botId}:${scope.projectId}`;
    setState((draft) => {
      draft.scopeBusy = key;
      draft.chatNotice = undefined;
    });
    try {
      const updated = await api.putScope(chatId, scope, level);
      setState((draft) => {
        if (draft.selectedId !== chatId) return;
        draft.scopes = draft.scopes.map((item) =>
          item.botId === updated.botId && item.projectId === updated.projectId ? updated : item,
        );
      });
    } catch (cause) {
      const conflict = whatsappFailure(cause).kind === "conflict";
      setState((draft) => {
        draft.chatNotice = conflict ? "whatsapp.levels.conflict" : errorKey(cause, "whatsapp.errors.save");
      });
      if (conflict) await loadScopes(chatId);
    } finally {
      setState((draft) => {
        draft.scopeBusy = undefined;
      });
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Ligações do dono e padrões

  async function loadLinks() {
    const api = props.api;
    if (api === undefined) return;
    try {
      const links = await api.links();
      setState((draft) => {
        draft.links = [...links];
        draft.linksStatus = "ready";
      });
    } catch {
      setState((draft) => {
        draft.linksStatus = "failed";
      });
    }
  }

  async function link(chatId: string, botId: string, projectId: string) {
    const api = props.api;
    if (api === undefined || state.linkBusy !== undefined) return;
    setState((draft) => {
      draft.linkBusy = `${chatId}:${botId}`;
      draft.chatNotice = undefined;
    });
    try {
      const created = await api.putLink(chatId, botId, projectId);
      setState((draft) => {
        draft.links = [
          ...draft.links.filter((item) => !(item.chatId === created.chatId && item.botId === created.botId)),
          created,
        ];
      });
    } catch (cause) {
      const conflict = whatsappFailure(cause).kind === "conflict";
      setState((draft) => {
        draft.chatNotice = conflict ? "whatsapp.links.conflict" : errorKey(cause, "whatsapp.errors.save");
      });
      await loadLinks();
    } finally {
      setState((draft) => {
        draft.linkBusy = undefined;
      });
    }
  }

  async function unlink(chatId: string, botId: string) {
    const api = props.api;
    if (api === undefined || state.linkBusy !== undefined) return;
    setState((draft) => {
      draft.linkBusy = `${chatId}:${botId}`;
      draft.chatNotice = undefined;
    });
    try {
      await api.removeLink(chatId, botId);
      setState((draft) => {
        draft.links = draft.links.filter((item) => !(item.chatId === chatId && item.botId === botId));
      });
    } catch (cause) {
      setState((draft) => {
        draft.chatNotice = errorKey(cause, "whatsapp.errors.save");
      });
      await loadLinks();
    } finally {
      setState((draft) => {
        draft.linkBusy = undefined;
      });
    }
  }

  async function loadDefaults(botId: string) {
    const api = props.api;
    if (api === undefined) return;
    setState((draft) => {
      draft.defaultsStatus[botId] = "loading";
    });
    try {
      const items = await api.defaults(botId);
      setState((draft) => {
        draft.defaults[botId] = [...items];
        draft.defaultsStatus[botId] = "ready";
      });
    } catch {
      setState((draft) => {
        draft.defaultsStatus[botId] = "failed";
      });
    }
  }

  async function pickDefault(botId: string, current: WhatsAppDefault, level: WhatsAppDefaultLevel) {
    const api = props.api;
    if (api === undefined || state.defaultBusy !== undefined) return;
    setState((draft) => {
      draft.defaultBusy = `${botId}:${current.projectId}`;
      draft.defaultsNotice = undefined;
    });
    try {
      const updated = await api.putDefault(botId, current, level);
      setState((draft) => {
        draft.defaults[botId] = (draft.defaults[botId] ?? []).map((item) =>
          item.projectId === updated.projectId ? updated : item,
        );
        draft.defaultsNotice = "whatsapp.defaults.saved";
      });
    } catch (cause) {
      const conflict = whatsappFailure(cause).kind === "conflict";
      setState((draft) => {
        draft.defaultsNotice = conflict ? "whatsapp.defaults.conflict" : errorKey(cause, "whatsapp.errors.save");
      });
      if (conflict) await loadDefaults(botId);
    } finally {
      setState((draft) => {
        draft.defaultBusy = undefined;
      });
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Nomes

  const bots = createMemo(() => roster?.state.items ?? []);
  const botName = (botId: string) => roster?.byId(botId)?.name ?? i18n.t("whatsapp.unknownBot");
  const projectName = (projectId: string) => {
    const project = projects?.byId(projectId);
    if (project === undefined) return i18n.t("whatsapp.unknownProject");
    return project.personal ? i18n.t("botProjects.personal") : project.name;
  };
  const activeProjectsOf = (botId: string): BotProject[] =>
    (projects?.state.items ?? []).filter(
      (project) => project.archivedAt === undefined && project.botIds.includes(botId),
    );
  const linkBots = createMemo<LinkBot[]>(() =>
    bots().map((bot) => ({
      id: bot.id,
      name: bot.name,
      projects: activeProjectsOf(bot.id).map((project) => ({ id: project.id, name: projectName(project.id) })),
    })),
  );
  const linkChatName = (item: WhatsAppLink) => {
    if (item.chatKind === "self") return i18n.t("whatsapp.chat.self");
    const chat = state.chats.find((candidate) => candidate.id === item.chatId);
    return chat === undefined ? i18n.t("whatsapp.chat.ownerGroup") : chatLabel(chat, (key) => i18n.t(key));
  };

  // Rascunhos de resposta no WhatsApp esperando o dono (do feed de Decisões).
  const drafts = createMemo(() =>
    (decisions?.state.items ?? []).filter(
      (item): item is Extract<DecisionItem, { kind: "draft" }> =>
        item.kind === "draft" &&
        item.channelKind === "whatsapp" &&
        isDecisionPending(item, decisions?.state.nowMs ?? 0),
    ),
  );
  const chatDrafts = createMemo(() => drafts().filter((item) => item.target.toLowerCase() === state.selectedId));
  const draftChatName = (target: string) => {
    const chat = state.chats.find((candidate) => candidate.id === target.toLowerCase());
    return chat === undefined ? i18n.t("whatsapp.drafts.unknownChat") : chatLabel(chat, (key) => i18n.t(key));
  };

  // -------------------------------------------------------------------------------------------------------------
  // Ciclo de vida e eventos

  onSettled(() => {
    void loadAccount();
    if (decisions !== undefined && decisions.state.status === "idle") void decisions.load();
  });

  createEffect(
    () => connected(),
    (on) => {
      if (!on) return;
      void loadChats();
      void loadLinks();
    },
  );

  createEffect(
    () => (state.tab === "defaults" && connected() ? bots().map((bot) => bot.id) : []),
    (botIds) => {
      for (const botId of botIds) if (state.defaults[botId] === undefined) void loadDefaults(botId);
    },
  );

  let chatsTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshChatsSoon = () => {
    if (chatsTimer !== undefined) clearTimeout(chatsTimer);
    chatsTimer = setTimeout(() => void loadChats(), 300);
  };

  const stop = props.listen?.((frame) => {
    const event = whatsappEvent(frame);
    if (event === undefined) return;
    if (event.type === "resync") {
      void loadAccount();
      if (connected()) {
        void loadChats();
        void loadLinks();
      }
      const chatId = state.selectedId;
      if (chatId !== undefined) void loadMessages(chatId);
      return;
    }
    if (event.type === "whatsapp.changed") {
      setState((draft) => {
        if (draft.account !== undefined) draft.account = { ...draft.account, state: event.state };
      });
      if (event.state === "pending_qr") showPairing(event.qr, event.pairingCode);
      else clearPairing();
      void loadAccount();
      return;
    }
    if (!connected()) return;
    refreshChatsSoon();
    if (event.chatId.toLowerCase() === state.selectedId) void loadMessages(event.chatId.toLowerCase());
  });

  onCleanup(() => {
    stop?.();
    stopTicker();
    if (searchTimer !== undefined) clearTimeout(searchTimer);
    if (chatsTimer !== undefined) clearTimeout(chatsTimer);
    // O QR sai da memória junto com a tela.
    setState((draft) => {
      draft.pairing = undefined;
    });
  });

  const owner = () => ownerNumber(state.account?.ownerJid);
  const tabItems = createMemo(() => [
    { value: "chats", label: i18n.t("whatsapp.tabs.chats"), icon: "message" as const },
    { value: "defaults", label: i18n.t("whatsapp.tabs.defaults"), icon: "adjustments" as const },
    { value: "links", label: i18n.t("whatsapp.tabs.links"), icon: "robot" as const, count: state.links.length },
  ]);

  return (
    <div class="ap-page wa-page">
      <header class="thread-head ap-page-head">
        <Icon name="brand-whatsapp" />
        <div class="who">
          <b>{i18n.t("whatsapp.title")}</b>
          <span class="cap">{i18n.t("whatsapp.subtitle")}</span>
        </div>
        <span class="ap-head-spacer" />
        <Show when={state.status === "ready"}>
          <AccountStateLabel view={view()} />
        </Show>
        <UiModeSwitch />
      </header>
      <div class="ap-scroll">
        <div class="wa-layout">
          <Show when={state.notice}>
            {(key) => (
              <div class="notice wa-notice" role="status">
                <Icon name="circle-check" />
                <span class="notice-text">{i18n.t(key())}</span>
              </div>
            )}
          </Show>
          <Switch>
            <Match when={props.api === undefined || state.status === "offline"}>
              <div class="empty wa-empty">
                <div class="empty-ico">
                  <Icon name="plug-x" />
                </div>
                <h2 class="empty-title">{i18n.t("whatsapp.offline.title")}</h2>
                <p class="empty-text">{i18n.t("whatsapp.offline.text")}</p>
              </div>
            </Match>
            <Match when={state.status === "loading"}>
              <div class="bot-empty-page" role="status">
                <Spinner label={i18n.t("whatsapp.loading")} />
              </div>
            </Match>
            <Match when={state.status === "failed"}>
              <div class="notice danger wa-notice" role="alert">
                <Icon name="alert-circle" />
                <span class="notice-text">{i18n.t("whatsapp.errors.load")}</span>
                <Button size="sm" variant="ghost" onClick={() => void loadAccount()}>
                  {i18n.t("whatsapp.retry")}
                </Button>
              </div>
            </Match>
            <Match when={!connected()}>
              <PairingCard
                view={view()}
                qr={state.pairing?.qr}
                code={state.pairing?.code}
                expired={state.expired}
                secondsLeft={secondsLeft()}
                busy={
                  state.busy === "connect" || state.busy === "code" || state.busy === "restart" ? state.busy : undefined
                }
                error={state.error}
                onConnect={(apiKey) => void connect(apiKey)}
                onPairingCode={(phone) => void askCode(phone)}
                onRestart={() => void removeAccount("restart")}
              />
            </Match>
            <Match when={true}>
              <section class="wa-account" aria-label={i18n.t("whatsapp.account.title")}>
                <span class="wa-pair-ico" aria-hidden="true">
                  <Icon name="brand-whatsapp" />
                </span>
                <div class="wa-account-text">
                  <b>
                    <Show when={owner()} fallback={i18n.t("whatsapp.account.connected")}>
                      {(number) => i18n.t("whatsapp.account.connectedAs", { number: number() })}
                    </Show>
                  </b>
                  <span class="cap">
                    <Show when={state.account?.historyImportedAt} fallback={i18n.t("whatsapp.account.importing")}>
                      {(at) => i18n.t("whatsapp.account.imported", { at: i18n.format.dateTime(new Date(at())) })}
                    </Show>
                  </span>
                  <Show when={state.confirmRemove}>
                    <span class="cap wa-danger-text">{i18n.t("whatsapp.account.removeConsequence")}</span>
                  </Show>
                </div>
                <div class="wa-account-acts">
                  <Show when={uiMode.advanced()}>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="refresh"
                      disabled={state.busy !== undefined}
                      onClick={() => void rotate()}
                    >
                      {i18n.t("whatsapp.account.rotate")}
                    </Button>
                  </Show>
                  <Show
                    when={state.confirmRemove}
                    fallback={
                      <Button
                        size="sm"
                        variant="secondary"
                        destructive
                        disabled={state.busy !== undefined}
                        onClick={() =>
                          setState((draft) => {
                            draft.confirmRemove = true;
                          })
                        }
                      >
                        {i18n.t("whatsapp.account.remove")}
                      </Button>
                    }
                  >
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={state.busy !== undefined}
                      onClick={() =>
                        setState((draft) => {
                          draft.confirmRemove = false;
                        })
                      }
                    >
                      {i18n.t("whatsapp.cancel")}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={state.busy !== undefined}
                      onClick={() => void removeAccount("remove")}
                    >
                      {i18n.t("whatsapp.account.removeConfirm")}
                    </Button>
                  </Show>
                </div>
              </section>
              <Show when={state.error}>
                {(key) => (
                  <div class="notice danger wa-notice" role="alert">
                    <Icon name="alert-circle" />
                    <span class="notice-text">{i18n.t(key())}</span>
                  </div>
                )}
              </Show>

              <Show when={drafts().length > 0}>
                <section class="wa-drafts" aria-label={i18n.t("whatsapp.drafts.title")}>
                  <div class="vault-bar">
                    <b class="cn-bar-title">{i18n.t("whatsapp.drafts.title")}</b>
                    <span class="cap">{String(drafts().length)}</span>
                    <span class="ap-head-spacer" />
                    <Button size="sm" variant="ghost" onClick={() => props.navigate("/decisions")}>
                      {i18n.t("whatsapp.drafts.openDecisions")}
                    </Button>
                  </div>
                  <ul class="wa-rows">
                    <For each={drafts()} keyed={(item) => item.id}>
                      {(item) => (
                        <li class="wa-row" data-draft={item().id}>
                          <Icon name="file-text" />
                          <span class="wa-row-text">
                            <b class="ellipsis">
                              {i18n.t("whatsapp.drafts.line", {
                                bot: botName(item().botId),
                                chat: draftChatName(item().target),
                              })}
                            </b>
                            <span class="cap ellipsis">{item().body}</span>
                          </span>
                          <Show when={state.chats.some((chat) => chat.id === item().target.toLowerCase())}>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => {
                                const chat = state.chats.find(
                                  (candidate) => candidate.id === item().target.toLowerCase(),
                                );
                                if (chat !== undefined) openChat(chat);
                              }}
                            >
                              {i18n.t("whatsapp.drafts.review")}
                            </Button>
                          </Show>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              </Show>

              <Tabs
                aria-label={i18n.t("whatsapp.tabs.label")}
                value={state.tab}
                onChange={(value) =>
                  setState((draft) => {
                    draft.tab = value as Tab;
                  })
                }
                items={tabItems()}
                class="wa-tabs"
              >
                <TabPanel value="chats">
                  <div class={["wa-split", { "with-detail": selected() !== undefined }]}>
                    <ChatList
                      chats={state.chats}
                      status={state.chatsStatus}
                      query={state.query}
                      selectedId={state.selectedId}
                      hasMore={state.chatsCursor !== null}
                      loadingMore={state.loadingMore}
                      panelId={panelId}
                      onQuery={onQuery}
                      onOpen={openChat}
                      onMore={() => void loadChats(true)}
                      onRetry={() => void loadChats()}
                      onEscape={closeChat}
                    />
                    <Show
                      when={selected()}
                      fallback={
                        <div class="empty wa-pick">
                          <div class="empty-ico">
                            <Icon name="message" />
                          </div>
                          <p class="empty-text">{i18n.t("whatsapp.chats.pick")}</p>
                        </div>
                      }
                    >
                      {(chat) => (
                        <ChatView
                          id={panelId}
                          titleId={titleId}
                          chat={chat()}
                          messages={state.messages}
                          messagesStatus={state.messagesStatus}
                          hasOlder={state.messagesCursor !== null}
                          loadingOlder={state.loadingOlder}
                          scopes={state.scopes}
                          scopesStatus={state.scopesStatus}
                          scopeBusy={state.scopeBusy}
                          notice={state.chatNotice}
                          botName={botName}
                          projectName={projectName}
                          onLevel={(scope, level) => void pickLevel(scope, level)}
                          onOlder={() => void loadMessages(chat().id, true)}
                          onRetry={() => {
                            void loadMessages(chat().id);
                            if (!isOwnerChat(chat())) void loadScopes(chat().id);
                          }}
                          onClose={closeChat}
                          links={
                            <ChatLinks
                              chat={chat()}
                              links={state.links.filter((item) => item.chatId === chat().id)}
                              bots={linkBots()}
                              busy={state.linkBusy}
                              onLink={(botId, projectId) => void link(chat().id, botId, projectId)}
                              onUnlink={(botId) => void unlink(chat().id, botId)}
                            />
                          }
                          drafts={
                            <Show when={chatDrafts().length > 0}>
                              <section class="rt-sec wa-section" aria-label={i18n.t("whatsapp.drafts.inChat")}>
                                <h3 class="wa-section-title">{i18n.t("whatsapp.drafts.inChat")}</h3>
                                <For each={chatDrafts()} keyed={(item) => item.id}>
                                  {(item) => (
                                    <DecisionCard
                                      item={item()}
                                      bot={roster?.byId(item().botId)}
                                      nowMs={decisions?.state.nowMs ?? Date.now()}
                                      offline={decisions === undefined || !decisions.online()}
                                      submitting={decisions?.state.submitting[item().id]}
                                      notice={decisions?.state.notices[item().id]}
                                      onDecide={(action, edit) =>
                                        decisions === undefined
                                          ? Promise.resolve({ ok: false, code: "unavailable" } as const)
                                          : decisions.decide(item().id, action, edit)
                                      }
                                      onSettled={(value) => decisions?.settle(item().id, value)}
                                    />
                                  )}
                                </For>
                              </section>
                            </Show>
                          }
                        />
                      )}
                    </Show>
                  </div>
                  <p class="cap wa-hint">{i18n.t("whatsapp.chats.hint")}</p>
                </TabPanel>
                <TabPanel value="defaults">
                  <Show when={state.defaultsNotice}>
                    {(key) => (
                      <div class="notice wa-notice" role="status">
                        <Icon name="info-circle" />
                        <span class="notice-text">{i18n.t(key())}</span>
                      </div>
                    )}
                  </Show>
                  <DefaultLevels
                    bots={bots()}
                    defaults={state.defaults}
                    status={state.defaultsStatus}
                    busy={state.defaultBusy}
                    projectName={projectName}
                    onPick={(botId, current, level) => void pickDefault(botId, current, level)}
                    onRetry={(botId) => void loadDefaults(botId)}
                  />
                </TabPanel>
                <TabPanel value="links">
                  <Show when={state.chatNotice}>
                    {(key) => (
                      <div class="notice warn wa-notice" role="status">
                        <Icon name="alert-triangle" />
                        <span class="notice-text">{i18n.t(key())}</span>
                      </div>
                    )}
                  </Show>
                  <OwnerLinks
                    links={state.links}
                    status={state.linksStatus}
                    chatName={linkChatName}
                    botName={botName}
                    projectName={projectName}
                    busy={state.linkBusy}
                    onUnlink={(item) => void unlink(item.chatId, item.botId)}
                    onRetry={() => void loadLinks()}
                  />
                </TabPanel>
              </Tabs>
            </Match>
          </Switch>
        </div>
      </div>
    </div>
  );
}
