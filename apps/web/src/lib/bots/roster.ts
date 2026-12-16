/**
 * Shared state for the workspace bots list, VPS connection state, and bot CRUD/provisioning actions
 * (issue #169, spec M2-05). Stored in a Solid `createStore` and provided via `BotRosterContext`.
 */
import type { BotsCommandError, BotsErrorCode } from "@disruptive/desktop";
import type { Element as SolidElement } from "solid-js";
import { createComponent, createContext, createStore, type Store, useContext } from "solid-js";

import { decodeEventServerFrame } from "../../../../../packages/contracts/src/bots/events.ts";
import {
  type Bot,
  type BotCreated,
  type BotCreateRequest,
  type BotPatchRequest,
  type BotStatus,
  type BotsApi,
  type BotVpsConnectionState,
  type DmOpened,
  generateIdempotencyKey,
} from "./api.ts";
import { toBotsError } from "./errors.ts";

export type BotRosterStatus = "idle" | "loading" | "ready" | "error";

export interface BotRosterState {
  items: Bot[];
  status: BotRosterStatus;
  error: BotsErrorCode | undefined;
  connection: BotVpsConnectionState;
}

export type BotMutationResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: BotsCommandError };

type PermissionApi = Pick<BotsApi, "permissions" | "patchPermissions">;
export interface BotRosterController {
  readonly permissionApi: PermissionApi | undefined;
  readonly state: Store<BotRosterState>;
  readonly load: () => Promise<void>;
  readonly create: (input: BotCreateRequest) => Promise<BotMutationResult<BotCreated>>;
  readonly update: (botId: string, patch: BotPatchRequest) => Promise<BotMutationResult<Bot>>;
  readonly retryProvision: (botId: string) => Promise<BotMutationResult<Bot>>;
  readonly stop: (botId: string) => Promise<BotMutationResult<Bot>>;
  readonly openDm: (botId: string, projectId?: string) => Promise<BotMutationResult<DmOpened>>;
  readonly byId: (botId: string) => Bot | undefined;
  readonly setConnection: (connection: BotVpsConnectionState) => void;
  readonly applyEvent: (raw: unknown) => void;
}

export interface BotRosterOptions {
  readonly api:
    | (Pick<BotsApi, "list" | "get" | "create" | "patch" | "start" | "stop" | "openDm"> & Partial<PermissionApi>)
    | undefined;
  readonly initialConnection?: BotVpsConnectionState | undefined;
  readonly initialItems?: readonly Bot[] | undefined;
  readonly initialStatus?: BotRosterStatus | undefined;
  readonly initialError?: BotsErrorCode | undefined;
}

const VALID_STATUSES: ReadonlySet<string> = new Set<BotStatus>([
  "starting",
  "idle",
  "busy",
  "waiting",
  "stopped",
  "failed",
]);

function botSummary(created: BotCreated): Bot {
  return {
    id: created.id,
    name: created.name,
    face: created.face,
    description: created.description,
    instructions: created.instructions,
    brain: created.brain,
    ...(created.fallback === undefined ? {} : { fallback: created.fallback }),
    status: created.status,
  };
}

export function createBotRosterController(options: BotRosterOptions): BotRosterController {
  const [state, setState] = createStore<BotRosterState>({
    items: options.initialItems === undefined ? [] : [...options.initialItems],
    status: options.initialStatus ?? (options.initialItems !== undefined ? "ready" : "idle"),
    error: options.initialError,
    connection: options.initialConnection ?? (options.api === undefined ? "offline" : "connected"),
  });

  let requestSeq = 0;

  const upsert = (bot: Bot) => {
    setState((draft) => {
      const idx = draft.items.findIndex((item) => item.id === bot.id);
      if (idx === -1) draft.items.push(bot);
      else draft.items[idx] = bot;
    });
  };

  const load = async (): Promise<void> => {
    if (options.api === undefined) {
      setState((draft) => {
        draft.status = "ready";
        draft.error = undefined;
      });
      return;
    }
    const mine = ++requestSeq;
    setState((draft) => {
      draft.status = "loading";
      draft.error = undefined;
    });
    try {
      const collected: Bot[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
        const page = await options.api.list(cursor);
        if (mine !== requestSeq) return;
        collected.push(...page.items);
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      if (mine !== requestSeq) return;
      setState((draft) => {
        draft.items = collected;
        draft.status = "ready";
        draft.error = undefined;
      });
    } catch (cause) {
      if (mine !== requestSeq) return;
      const err = toBotsError(cause);
      setState((draft) => {
        draft.status = "error";
        draft.error = err.code;
      });
    }
  };

  const create = async (input: BotCreateRequest): Promise<BotMutationResult<BotCreated>> => {
    if (options.api === undefined || state.connection === "offline") {
      return { ok: false, error: { code: "unavailable" } };
    }
    try {
      const created = await options.api.create(input, generateIdempotencyKey());
      upsert(botSummary(created));
      setState((draft) => {
        if (draft.status === "idle") draft.status = "ready";
      });
      return { ok: true, data: created };
    } catch (cause) {
      return { ok: false, error: toBotsError(cause) };
    }
  };

  const update = async (botId: string, patch: BotPatchRequest): Promise<BotMutationResult<Bot>> => {
    if (options.api === undefined || state.connection === "offline") {
      return { ok: false, error: { code: "unavailable" } };
    }
    try {
      const updated = await options.api.patch(botId, patch, generateIdempotencyKey());
      upsert(updated);
      return { ok: true, data: updated };
    } catch (cause) {
      return { ok: false, error: toBotsError(cause) };
    }
  };

  const retryProvision = async (botId: string): Promise<BotMutationResult<Bot>> => {
    if (options.api === undefined || state.connection === "offline") {
      return { ok: false, error: { code: "unavailable" } };
    }
    try {
      const updated = await options.api.start(botId);
      upsert(updated);
      return { ok: true, data: updated };
    } catch (cause) {
      return { ok: false, error: toBotsError(cause) };
    }
  };

  const stop = async (botId: string): Promise<BotMutationResult<Bot>> => {
    if (options.api === undefined || state.connection === "offline") {
      return { ok: false, error: { code: "unavailable" } };
    }
    try {
      const updated = await options.api.stop(botId);
      upsert(updated);
      return { ok: true, data: updated };
    } catch (cause) {
      return { ok: false, error: toBotsError(cause) };
    }
  };

  const openDm = async (botId: string, projectId?: string): Promise<BotMutationResult<DmOpened>> => {
    if (options.api === undefined || state.connection === "offline") {
      return { ok: false, error: { code: "unavailable" } };
    }
    try {
      const opened = await options.api.openDm(botId, projectId);
      return { ok: true, data: opened };
    } catch (cause) {
      return { ok: false, error: toBotsError(cause) };
    }
  };

  const byId = (botId: string): Bot | undefined => state.items.find((item) => item.id === botId);

  const setConnection = (connection: BotVpsConnectionState) => {
    const cameBack = connection === "connected" && state.connection !== "connected";
    setState((draft) => {
      draft.connection = connection;
    });
    if (cameBack && options.api !== undefined) void load();
  };

  const applyEvent = (raw: unknown) => {
    let frame: ReturnType<typeof decodeEventServerFrame>;
    try {
      frame = decodeEventServerFrame(raw);
    } catch {
      return;
    }
    if (frame.type === "resync.required") {
      if (state.status !== "idle") void load();
      return;
    }
    if (frame.type === "bot.changed") {
      const { botId, status } = frame.data;
      if (!VALID_STATUSES.has(status)) return;
      const existing = state.items.findIndex((item) => item.id === botId);
      if (existing === -1) {
        void load();
        return;
      }
      setState((draft) => {
        const target = draft.items[existing];
        if (target !== undefined) draft.items[existing] = { ...target, status: status as BotStatus };
      });
    }
  };

  return {
    permissionApi:
      options.api?.permissions && options.api.patchPermissions
        ? { permissions: options.api.permissions, patchPermissions: options.api.patchPermissions }
        : undefined,
    state,
    load,
    create,
    update,
    retryProvision,
    stop,
    openDm,
    byId,
    setConnection,
    applyEvent,
  };
}

export const BotRosterContext = createContext<BotRosterController>();

export interface BotRosterProviderProps {
  readonly controller: BotRosterController;
  readonly children?: SolidElement;
}

export function BotRosterProvider(props: BotRosterProviderProps): SolidElement {
  return createComponent(BotRosterContext, {
    value: props.controller,
    get children() {
      return props.children;
    },
  });
}

export function useBotRoster(): BotRosterController | undefined {
  try {
    return useContext(BotRosterContext);
  } catch {
    return undefined;
  }
}
