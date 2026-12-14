/**
 * State of the link with the bots VPS (#160, spec M2-02): whether this computer is paired, the live link
 * state, and the paired devices. One controller for the app, shared through `BotsContext`, so the shell can
 * show a revoked link and Ajustes › Dispositivos can connect, list and revoke.
 *
 * The VPS being away never blocks the ADE: every failure lands in the state, nothing throws to the caller.
 */
import { createContext, createStore, flush, type Store, useContext } from "solid-js";

import type { DeviceSummary } from "../../../../../packages/contracts/src/bots/devices.ts";
import { decodeEventServerFrame } from "../../../../../packages/contracts/src/bots/events.ts";
import type { BotsErrorCode, BotsLinkSnapshot, BotsNative, PairInput } from "./native.ts";

export type BotsStatusKind = "loading" | "unpaired" | "paired" | "unavailable" | "failed";
export type DevicesStatus = "idle" | "loading" | "ready" | "failed";

export interface BotsViewState {
  status: BotsStatusKind;
  origin: string | undefined;
  deviceId: string | undefined;
  link: BotsLinkSnapshot;
  /** The VPS ended this pairing (revoked elsewhere). Cleared by the next pairing. */
  revoked: boolean;
  /** This computer was disconnected but the VPS did not confirm the revocation (it was away). */
  remoteUnconfirmed: boolean;
  devices: DeviceSummary[];
  devicesStatus: DevicesStatus;
  devicesError: BotsErrorCode | undefined;
  nextCursor: string | null;
}

export interface CommandFailure {
  readonly code: BotsErrorCode;
  readonly retryAfterMs?: number;
}

export interface BotsController {
  readonly state: Store<BotsViewState>;
  /** `undefined` outside the desktop shell. */
  readonly native: BotsNative | undefined;
  /** Reads the pairing, follows the link and dials the event channel. Never throws. */
  readonly start: () => Promise<void>;
  readonly pair: (input: PairInput) => Promise<CommandFailure | undefined>;
  /** First page, or the next one with `more`. */
  readonly loadDevices: (more?: boolean) => Promise<void>;
  readonly revoke: (deviceId: string) => Promise<CommandFailure | undefined>;
  readonly unpair: () => Promise<{ readonly remoteRevoked: boolean } | CommandFailure>;
  readonly dispose: () => void;
}

const failure = (cause: unknown): CommandFailure => {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const { code, retryAfterMs } = cause as { code: BotsErrorCode; retryAfterMs?: number };
    return retryAfterMs === undefined ? { code } : { code, retryAfterMs };
  }
  return { code: "protocol" };
};

export function createBotsController(native: BotsNative | undefined): BotsController {
  const [state, setState] = createStore<BotsViewState>({
    status: native === undefined ? "unavailable" : "loading",
    origin: undefined,
    deviceId: undefined,
    link: { state: "unpaired" },
    revoked: false,
    remoteUnconfirmed: false,
    devices: [],
    devicesStatus: "idle",
    devicesError: undefined,
    nextCursor: null,
  });
  const stops: Array<() => void> = [];
  /** Changes with every pairing and disconnection: answers from an older one are dropped. */
  let epoch = 0;
  /** The latest device request; an older one that answers late is dropped. */
  let request = 0;
  /** Devices revoked during this pairing: a list loaded meanwhile must not bring them back. */
  const revokedIds = new Set<string>();
  const nextPairing = () => {
    epoch += 1;
    request += 1;
    revokedIds.clear();
  };
  const withoutRevoked = (items: ReadonlyArray<DeviceSummary>) => items.filter((item) => !revokedIds.has(item.id));

  const toUnpaired = (revoked: boolean, remoteUnconfirmed = false) => {
    nextPairing();
    setState((draft) => {
      draft.status = "unpaired";
      draft.remoteUnconfirmed = remoteUnconfirmed;
      draft.origin = undefined;
      draft.deviceId = undefined;
      draft.revoked = revoked;
      draft.devices = [];
      draft.devicesStatus = "idle";
      draft.devicesError = undefined;
      draft.nextCursor = null;
    });
  };

  /** Reloads the list if it was already shown: after a resync or when the VPS comes back. */
  const refreshIfShown = () => {
    if (state.status === "paired" && state.devicesStatus !== "idle") void loadDevices();
  };

  const applyLink = (link: BotsLinkSnapshot) => {
    const cameBack = link.state === "online" && state.link.state !== "online";
    setState((draft) => {
      draft.link = link.retryInMs === undefined ? { state: link.state } : link;
    });
    // The native side already forgot the pairing: back to the connection screen.
    if (link.state === "revoked") toUnpaired(true);
    else if (link.state === "unpaired" && state.status === "paired") toUnpaired(false);
    // Devices paired or revoked while the VPS was away only show up in a fresh list.
    else if (cameBack) refreshIfShown();
  };

  /** Server frames are external content: only what the v1 schema accepts is used. */
  const applyFrame = (raw: unknown) => {
    let frame: ReturnType<typeof decodeEventServerFrame>;
    try {
      frame = decodeEventServerFrame(raw);
    } catch {
      return;
    }
    if (frame.type === "resync.required") {
      // The server could not replay what was missed: reload, keeping the revocations seen meanwhile.
      refreshIfShown();
      return;
    }
    if (frame.type === "device.revoked") {
      const revokedId = frame.data.deviceId;
      revokedIds.add(revokedId);
      setState((draft) => {
        draft.devices = draft.devices.filter((device) => device.id !== revokedId);
      });
    }
  };

  const start = async () => {
    if (native === undefined) return;
    stops.push(native.onLink(applyLink), native.onEvent(applyFrame));
    try {
      const status = await native.status();
      setState((draft) => {
        draft.status = status.paired ? "paired" : "unpaired";
        draft.origin = status.origin;
        draft.deviceId = status.deviceId;
        draft.revoked = status.link.state === "revoked";
        draft.link = status.link;
      });
      if (status.paired) applyLink(await native.connect());
    } catch {
      setState((draft) => {
        draft.status = "failed";
      });
    }
  };

  async function loadDevices(more = false): Promise<void> {
    if (native === undefined || state.status !== "paired") return;
    const after = more ? (state.nextCursor ?? undefined) : undefined;
    if (more && after === undefined) return;
    const mine = { epoch, request: ++request };
    const current = () => mine.epoch === epoch && mine.request === request && state.status === "paired";
    setState((draft) => {
      draft.devicesStatus = "loading";
      draft.devicesError = undefined;
    });
    try {
      const page = await native.devices(after);
      // Another pairing, a disconnection or a newer request happened meanwhile: this answer is old.
      if (!current()) return;
      const items = withoutRevoked(page.items);
      setState((draft) => {
        draft.devices = more ? [...draft.devices, ...items] : [...items];
        draft.nextCursor = page.nextCursor;
        draft.devicesStatus = "ready";
      });
    } catch (cause) {
      if (!current()) return;
      setState((draft) => {
        draft.devicesStatus = "failed";
        draft.devicesError = failure(cause).code;
      });
    }
  }

  const pair = async (input: PairInput) => {
    if (native === undefined) return { code: "not_paired" } as const;
    try {
      const status = await native.pair(input);
      nextPairing();
      setState((draft) => {
        draft.status = status.paired ? "paired" : "unpaired";
        draft.origin = status.origin;
        draft.deviceId = status.deviceId;
        draft.revoked = false;
        draft.remoteUnconfirmed = false;
        draft.link = status.link;
      });
      // Store writes are batched in Solid 2: apply them so the new pairing is what `loadDevices` reads.
      flush();
      void loadDevices();
      return undefined;
    } catch (cause) {
      return failure(cause);
    }
  };

  const revoke = async (deviceId: string) => {
    if (native === undefined) return { code: "not_paired" } as const;
    try {
      await native.revoke(deviceId);
      revokedIds.add(deviceId);
      if (deviceId === state.deviceId) {
        toUnpaired(false);
      } else {
        setState((draft) => {
          draft.devices = draft.devices.filter((device) => device.id !== deviceId);
        });
      }
      return undefined;
    } catch (cause) {
      const result = failure(cause);
      if (result.code === "not_found") void loadDevices();
      return result;
    }
  };

  const unpair = async () => {
    if (native === undefined) return { code: "not_paired" } as const;
    try {
      const result = await native.unpair();
      toUnpaired(false, !result.remoteRevoked);
      return result;
    } catch (cause) {
      return failure(cause);
    }
  };

  return {
    state,
    native,
    start,
    pair,
    loadDevices,
    revoke,
    unpair,
    dispose: () => {
      for (const stop of stops.splice(0)) stop();
    },
  };
}

export const BotsContext = createContext<BotsController>();

/** The app's controller, or `undefined` when no provider is mounted (tests of other screens). */
export function useBots(): BotsController | undefined {
  try {
    return useContext(BotsContext);
  } catch {
    return undefined;
  }
}
