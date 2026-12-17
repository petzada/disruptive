import type {
  AdeSuggestion,
  ConversationMessage,
  MessageCreateRequest,
  RoutineProposal,
  RunView,
} from "@disruptive/contracts";
import { createContext, createStore } from "solid-js";
import {
  decodeEventServerFrame,
  EventCursor,
  type EventEnvelope,
} from "../../../../../packages/contracts/src/bots/events.ts";
import { type BotsApi, generateIdempotencyKey } from "./api.ts";
import { toBotsError } from "./errors.ts";
import type { Vault } from "./vault.ts";

export type Target = { label: string; parentId?: string; replyToRunId?: string };
export type Card = {
  type: "key-request.changed" | "approval.changed" | "proposal.changed";
  id: string;
  runId?: string;
  conversationId?: string;
  botId?: string;
  state: string;
};
export interface ConversationState {
  status: "loading" | "ready" | "error";
  proposals: RoutineProposal[];
  suggestions: AdeSuggestion[];
  messages: ConversationMessage[];
  runs: RunView[];
  cards: Card[];
  projectId?: string;
  draft: string;
  target: Target | undefined;
  sending: boolean;
  error: "sendError" | "stopError" | undefined;
}

export function createConversation(
  botId: string,
  api: BotsApi,
  online: () => boolean,
  initial?: Partial<ConversationState>,
  keyRequests = new Map<string, Card>(),
) {
  const [state, set] = createStore<ConversationState>({
    status: "loading",
    proposals: [],
    suggestions: [],
    messages: [],
    runs: [],
    cards: [],
    draft: "",
    target: undefined,
    sending: false,
    error: undefined,
    ...initial,
  });
  const messages = new Map<string, ConversationMessage>();
  const runs = new Map<string, RunView>();
  const streams = new Map<string, number>();
  const revisions = new Map<string, number>();
  const opening: EventEnvelope[] = [];
  const pendingCards = new Map<string, Card>();
  function belongsToConversation(card: Card) {
    return card.runId !== undefined ? runs.has(card.runId) : id !== undefined && card.conversationId === id;
  }
  function addCard(card: Card) {
    set((d) => {
      d.cards = d.cards.filter((c) => c.type !== card.type || c.id !== card.id);
      d.cards.push(card);
    });
  }
  // Key events identify only the run. Wait for verified DM membership before displaying them.
  function attachRequests() {
    for (const [id, card] of keyRequests) {
      if (!belongsToConversation(card)) continue;
      addCard(card);
      keyRequests.delete(id);
    }
  }
  const encoder = new TextEncoder();
  let id: string | undefined;
  // Projeto da DM aberta, lido na hora (a escrita no store só aparece depois do próximo flush).
  let project: string | undefined;
  let after: string | undefined;
  let pending: Promise<void> | undefined;
  let again = false;
  let reset = false;
  let attempt: MessageCreateRequest | undefined;
  let sending = false;
  const stopping = new Set<string>();
  const publish = () =>
    set((d) => {
      d.messages = Array.from(messages.values()).sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      );
      d.runs = Array.from(runs.values());
    });

  // Propostas de rotina desta DM: as pendentes e as decididas (aceita, recusada, expirada), que o cartão mostra como
  // linha compacta, como memória e rascunho (#359, #362). Corre em paralelo à leitura da conversa e falha em silêncio.
  async function loadProposals() {
    const conversationId = id;
    const projectId = project;
    if (!api.routines || !conversationId || !projectId || !online()) return;
    try {
      const proposals = await api.routines.proposals(botId, { projectId });
      set((d) => {
        d.proposals = proposals
          .filter((p) => p.botId === botId && p.conversationId === conversationId && p.projectId === projectId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      });
    } catch {
      // A DM continua disponível se a consulta de propostas falhar.
    }
  }

  // A lista é crescente. Releia a última página incompleta para encontrar novas mensagens.
  async function readHistory(full: boolean) {
    if (!online()) return;
    if (state.status === "error")
      set((d) => {
        d.status = "loading";
      });
    const before = new Map(revisions);
    if (!id) {
      const dm = await api.openDm(botId, initial?.projectId);
      id = dm.conversationId;
      project = dm.projectId;
      set((d) => {
        d.projectId = dm.projectId;
      });
    }
    const conversationId = id;
    if (full) void loadProposals();
    if (full) {
      try {
        const cards = await api.suggestions(conversationId);
        set((d) => {
          d.suggestions = cards.filter((card) => card.conversationId === conversationId && card.botId === botId);
        });
      } catch {
        // A indisponibilidade dos cartões não deve impedir a leitura da DM.
      }
    }
    for (const frame of opening.splice(0)) apply(frame);
    let cursor = full ? undefined : after;
    const visited = new Set<string>();
    const ids = new Set<string>();
    for (;;) {
      const page = await api.messages(conversationId, cursor);
      for (const m of page.items) {
        if (m.conversationId !== conversationId) continue;
        streams.delete(m.id);
        messages.set(m.id, m);
        if (m.runId) ids.add(m.runId);
      }
      if (page.nextCursor === null) break;
      if (visited.has(page.nextCursor)) throw new Error("cursor");
      cursor = page.nextCursor;
      visited.add(cursor);
    }
    after = cursor;
    publish();
    // Limite de concorrência ao recuperar os estados de turnos antigos.
    const missing = Array.from(ids).filter((key) => {
      const run = runs.get(key);
      return !run || (full && (run.state === "queued" || run.state === "running" || run.state === "waiting"));
    });
    for (let start = 0; start < missing.length; start += 6) {
      await Promise.all(
        missing.slice(start, start + 6).map(async (key) => {
          const revision = before.get(key);
          try {
            const run = await api.run(key);
            if (run.conversationId === conversationId && run.id === key && revision === revisions.get(key))
              runs.set(key, run);
          } catch (cause) {
            // A entrada pode estar persistida antes da admissão na fila.
            if (toBotsError(cause).code !== "not_found") throw cause;
          }
        }),
      );
    }
    for (const card of pendingCards.values()) if (belongsToConversation(card)) addCard(card);
    pendingCards.clear();
    attachRequests();
    for (const key of streams.keys()) {
      const state = runs.get(messages.get(key)?.runId ?? "")?.state;
      if (state === "failed" || state === "completed" || state === "interrupted") {
        streams.delete(key);
        messages.delete(key);
      }
    }
    publish();
    set((d) => {
      d.status = "ready";
    });
  }
  function reload(full = true): Promise<void> {
    reset ||= full;
    if (pending) {
      again = true;
      return pending;
    }
    pending = (async () => {
      do {
        again = false;
        const fullRead = reset;
        reset = false;
        try {
          await readHistory(fullRead);
        } catch {
          set((d) => {
            d.status = "error";
          });
        }
      } while (again);
      pending = undefined;
    })();
    return pending;
  }
  function apply(event: EventEnvelope) {
    if (event.type === "key-request.changed") {
      const { id, runId, state } = event.data;
      if (runs.has(runId)) {
        keyRequests.delete(id);
        addCard({ type: event.type, id, runId, state });
      }
      return;
    }
    // A routine proposal decided elsewhere (Decisões, another device) stops being pending here too (#359).
    if (event.type === "decision.changed") {
      const { kind, id: proposalId, state: next } = event.data;
      if (kind !== "routine_proposal" || (next !== "accepted" && next !== "rejected" && next !== "expired")) return;
      set((d) => {
        const index = d.proposals.findIndex((p) => p.id === proposalId);
        const found = d.proposals[index];
        if (found !== undefined && found.state === "pending") d.proposals[index] = { ...found, state: next };
      });
      return;
    }
    if (event.type === "approval.changed" || event.type === "proposal.changed") {
      const card: Card = { type: event.type, ...event.data };
      if (belongsToConversation(card)) addCard(card);
      else if (pending) pendingCards.set(`${card.type}:${card.id}`, card);
      return;
    }
    if (!id && pending) {
      opening.push(event);
      return;
    }
    if (!id || !("conversationId" in event.data) || event.data.conversationId !== id) return;
    if (event.type === "ade-suggestion.created") {
      void reload();
      return;
    }
    if (event.type === "message.created") {
      void reload(false);
      return;
    }
    if (event.type === "run.changed" || event.type === "run.delta") {
      const data = event.data;
      const old = runs.get(data.runId);
      revisions.set(data.runId, event.seq);
      if (event.type === "run.changed") {
        const status = event.data.state;
        if (
          status !== "queued" &&
          status !== "running" &&
          status !== "waiting" &&
          status !== "interrupted" &&
          status !== "completed" &&
          status !== "failed"
        )
          return;
        // routine.propose não emite evento próprio: a proposta nasce dentro do turno.
        if (status === "completed") void loadProposals();
        runs.set(data.runId, {
          id: data.runId,
          sessionId: data.sessionId,
          conversationId: id,
          state: status,
          lastSeq: event.seq,
          // Só o código tipado que a DM sabe resolver (#350); qualquer outro fica como falha genérica.
          ...(status === "failed" && event.data.failure === "login_required" ? { failure: "login_required" } : {}),
        });
        if (status === "failed")
          for (const key of streams.keys())
            if (messages.get(key)?.runId === data.runId) {
              streams.delete(key);
              messages.delete(key);
            }
        attachRequests();
        publish();
        return;
      }
      const { messageId, offset, text, runId, sessionId } = event.data;
      const current = messages.get(messageId);
      if (current && !streams.has(messageId)) return;
      const length = streams.get(messageId) ?? 0;
      if (offset !== length) return;
      streams.set(messageId, length + encoder.encode(text).length);
      const next: ConversationMessage = {
        id: messageId,
        conversationId: id,
        role: "bot",
        runId,
        createdAt: current?.createdAt ?? event.at,
        text: (current?.text ?? "") + text,
      };
      messages.set(messageId, next);
      if (!old) runs.set(runId, { id: runId, sessionId, conversationId: id, state: "running", lastSeq: event.seq });
      if (!old) attachRequests();
      // O texto cresce sem alterar a posição da linha na conversa.
      if (current) {
        set((d) => {
          const index = d.messages.findIndex((m) => m.id === messageId);
          if (index >= 0) d.messages[index] = next;
        });
      } else publish();
    }
  }
  async function send() {
    const text = state.draft.trim();
    if (!online() || !id || !text || sending || state.status !== "ready") return false;
    const target = state.target;
    if (
      !attempt ||
      attempt.text !== text ||
      attempt.parentId !== target?.parentId ||
      attempt.replyToRunId !== target?.replyToRunId
    ) {
      attempt = {
        text,
        clientMessageId: generateIdempotencyKey(),
        ...(target?.parentId ? { parentId: target.parentId } : {}),
        ...(target?.replyToRunId ? { replyToRunId: target.replyToRunId } : {}),
      };
    }
    sending = true;
    set((d) => {
      d.sending = true;
      d.error = undefined;
    });
    try {
      const accepted = await api.send(id, attempt);
      if (!messages.has(accepted.messageId))
        messages.set(accepted.messageId, {
          id: accepted.messageId,
          conversationId: id,
          role: "owner",
          text,
          createdAt: new Date().toISOString(),
          runId: accepted.runId,
          ...(attempt.parentId ? { parentId: attempt.parentId } : {}),
        });
      attempt = undefined;
      publish();
      set((d) => {
        d.draft = "";
        d.target = undefined;
      });
      void reload(false);
      return true;
    } catch {
      set((d) => {
        d.error = "sendError";
      });
      return false;
    } finally {
      sending = false;
      set((d) => {
        d.sending = false;
      });
    }
  }
  async function stop(key: string) {
    if (!online() || stopping.has(key)) return false;
    stopping.add(key);
    set((d) => {
      d.error = undefined;
    });
    try {
      const result = await api.interrupt(key);
      return result.runId === key;
    } catch {
      set((d) => {
        d.error = "stopError";
      });
      return false;
    } finally {
      stopping.delete(key);
    }
  }
  return {
    state,
    online,
    send,
    stop,
    reload,
    apply,
    conversationId: () => id,
    resolveKey: (requestId: string) =>
      set((d) => {
        const card = d.cards.find((c) => c.type === "key-request.changed" && c.id === requestId);
        if (card?.state === "pending") card.state = "resolved";
      }),
    edit: (text: string) =>
      set((d) => {
        d.draft = text;
      }),
    direct: (target?: Target) =>
      set((d) => {
        if (!d.sending) d.target = target;
      }),
  };
}
export type Conversation = ReturnType<typeof createConversation>;

export function createInbox(
  api: BotsApi,
  online: () => boolean,
  notify: (botId: string | undefined) => void,
  vault?: Vault,
) {
  const chats = new Map<string, Conversation>();
  const keyRequests = new Map<string, Card>();
  /** Telas que escutam quadros ao vivo (Conectores). `resync.required` e lacunas chegam como `{type:"resync"}`. */
  const listeners = new Set<(frame: unknown) => void>();
  const emit = (frame: unknown) => {
    for (const listener of listeners) listener(frame);
  };
  let cursor = new EventCursor();
  let active: string | undefined;
  const reload = () => {
    if (active) void chats.get(active)?.reload();
  };
  function open(botId: string, projectId?: string) {
    const key = projectId ? `${botId}:${projectId}` : botId;
    let chat = chats.get(key);
    if (!chat) {
      chat = createConversation(botId, api, online, projectId ? { projectId } : undefined, keyRequests);
      chats.set(key, chat);
    }
    active = key;
    void chat.reload();
    return chat;
  }
  function receive(raw: unknown) {
    let frame: ReturnType<typeof decodeEventServerFrame>;
    try {
      frame = decodeEventServerFrame(raw);
    } catch {
      return;
    }
    const step = cursor.step(frame);
    if (step.kind === "duplicate") return;
    if (step.kind === "resync") {
      reload();
      emit({ type: "resync" });
      return;
    }
    if (step.kind === "gap") {
      cursor = new EventCursor(frame.type === "resync.required" ? frame.data.throughSeq : frame.seq);
      reload();
      emit({ type: "resync" });
    }
    if (frame.type === "resync.required") return;
    // A ponte publica sessionId na resposta do bot, e só runId na entrada do dono.
    if (frame.type === "message.created" && frame.data.sessionId) {
      const conversation = frame.data.conversationId;
      const bot = Array.from(chats).find(([, chat]) => chat.conversationId() === conversation)?.[0];
      if (!bot || bot !== active || !document.hasFocus() || document.hidden) notify(bot?.split(":")[0]);
    }
    if (frame.type === "key-request.changed") {
      const { id, runId, state } = frame.data;
      keyRequests.delete(id);
      if (state === "pending") {
        keyRequests.set(id, { type: frame.type, id, runId, state });
      }
    }
    for (const chat of chats.values()) chat.apply(frame);
    emit(frame);
  }
  return {
    api,
    vault,
    open,
    receive,
    reload,
    listen: (listener: (frame: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: () => {
      active = undefined;
    },
    clear: () => {
      active = undefined;
      chats.clear();
      keyRequests.clear();
      cursor = new EventCursor();
    },
  };
}
export const InboxContext = createContext<ReturnType<typeof createInbox> | null>(null);
