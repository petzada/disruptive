import { describe, expect, test } from "bun:test";
import type { AdeEndpoint, AdeEndpointSource } from "@disruptive/contracts/client";
import {
  ADE_FAILED_EVENT as DESKTOP_FAILED,
  ADE_READY_EVENT as DESKTOP_READY,
  DesktopCommand,
} from "@disruptive/desktop";

import {
  ADE_CONNECTION_COMMAND,
  ADE_FAILED_EVENT,
  ADE_READY_EVENT,
  envSource,
  followRestarts,
  type TauriBridge,
  tauriSource,
} from "../src/lib/ade/source.ts";

/** In-memory Tauri: answers `invoke` with `answer` and lets the test emit events. */
function fakeTauri(answer: (command: string) => unknown) {
  const handlers = new Map<string, Set<(event: { readonly payload: unknown }) => void>>();
  const calls: string[] = [];
  const bridge: TauriBridge = {
    invoke: async <T>(command: string) => {
      calls.push(command);
      return (await answer(command)) as T;
    },
    listen: async <T>(event: string, handler: (event: { readonly payload: T }) => void) => {
      const set = handlers.get(event) ?? new Set();
      const wrapped = handler as (event: { readonly payload: unknown }) => void;
      set.add(wrapped);
      handlers.set(event, set);
      return () => {
        set.delete(wrapped);
      };
    },
  };
  return {
    bridge: async () => bridge,
    calls,
    emit: (event: string, payload: unknown) => {
      for (const handler of handlers.get(event) ?? []) handler({ payload });
    },
    listeners: (event: string) => handlers.get(event)?.size ?? 0,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const resolveSource = async (source: AdeEndpointSource): Promise<AdeEndpoint> =>
  typeof source === "function" ? await source() : source;

describe("names of the desktop contract", () => {
  test("match @disruptive/desktop (ade-ready, ade-failed, ade_connection)", () => {
    expect(ADE_READY_EVENT).toBe(DESKTOP_READY);
    expect(ADE_READY_EVENT).toBe("ade-ready");
    expect(ADE_FAILED_EVENT).toBe(DESKTOP_FAILED);
    expect(ADE_FAILED_EVENT).toBe("ade-failed");
    expect(ADE_CONNECTION_COMMAND).toBe(DesktopCommand.adeConnection);
  });
});

describe("tauriSource", () => {
  test("dials with {port, token} from ade_connection", async () => {
    const tauri = fakeTauri(() => ({ port: 4100, token: "abc" }));
    const source = tauriSource(tauri.bridge);
    const endpoint = await resolveSource(source.endpoint);
    expect(endpoint.url).toBe("ws://127.0.0.1:4100/ws");
    expect(endpoint.token).toBe("abc");
    expect(tauri.calls).toEqual(["ade_connection"]);
  });

  test("ade-ready maps to the new endpoint, and the unsubscribe stops it", async () => {
    const tauri = fakeTauri(() => ({ port: 1, token: "t" }));
    const source = tauriSource(tauri.bridge);
    const seen: AdeEndpoint[] = [];
    const stop = source.onReady?.((endpoint) => seen.push(endpoint));
    await tick();
    tauri.emit("ade-ready", { port: 5200, token: "new" });
    expect(seen.map((e) => [e.url, e.token])).toEqual([["ws://127.0.0.1:5200/ws", "new"]]);
    stop?.();
    expect(tauri.listeners("ade-ready")).toBe(0);
    tauri.emit("ade-ready", { port: 5300, token: "newer" });
    expect(seen).toHaveLength(1);
  });

  test("the old ade-restarted event is not followed", async () => {
    const tauri = fakeTauri(() => ({ port: 1, token: "t" }));
    const seen: AdeEndpoint[] = [];
    tauriSource(tauri.bridge).onReady?.((endpoint) => seen.push(endpoint));
    await tick();
    tauri.emit("ade-restarted", { port: 5200, token: "new" });
    expect(seen).toHaveLength(0);
  });

  test("ade-failed reports the reason", async () => {
    const tauri = fakeTauri(() => ({ port: 1, token: "t" }));
    const reasons: string[] = [];
    const stop = tauriSource(tauri.bridge).onFailed?.((reason) => reasons.push(reason));
    await tick();
    tauri.emit("ade-failed", { reason: "o sidecar não voltou" });
    expect(reasons).toEqual(["o sidecar não voltou"]);
    stop?.();
    expect(tauri.listeners("ade-failed")).toBe(0);
  });

  test("ade_connection rejecting (the sidecar gave up) is reported as a failure and rethrown", async () => {
    const tauri = fakeTauri(() => Promise.reject("desistiu depois de 3 tentativas"));
    const source = tauriSource(tauri.bridge);
    const reasons: string[] = [];
    source.onFailed?.((reason) => reasons.push(reason));
    await expect(resolveSource(source.endpoint)).rejects.toBe("desistiu depois de 3 tentativas");
    expect(reasons).toEqual(["desistiu depois de 3 tentativas"]);
  });

  test("unsubscribing before listen resolves still unlistens", async () => {
    const tauri = fakeTauri(() => ({ port: 1, token: "t" }));
    const stop = tauriSource(tauri.bridge).onReady?.(() => {});
    stop?.();
    await tick();
    expect(tauri.listeners("ade-ready")).toBe(0);
  });
});

describe("followRestarts", () => {
  test("dials the endpoint from ade-ready once, then goes back to the source", async () => {
    const tauri = fakeTauri(() => ({ port: 4100, token: "from-command" }));
    const source = tauriSource(tauri.bridge);
    let endpoint: AdeEndpointSource | undefined;
    const stop = followRestarts({ setEndpoint: (next) => (endpoint = next) }, source);
    await tick();
    tauri.emit("ade-ready", { port: 5200, token: "from-event" });
    if (endpoint === undefined) throw new Error("setEndpoint was not called");
    const first = await resolveSource(endpoint);
    expect([first.url, first.token]).toEqual(["ws://127.0.0.1:5200/ws", "from-event"]);
    const second = await resolveSource(endpoint);
    expect([second.url, second.token]).toEqual(["ws://127.0.0.1:4100/ws", "from-command"]);
    stop();
  });

  test("is a no-op for a source without restarts (VITE_ADE_URL)", () => {
    let called = false;
    const stop = followRestarts(
      {
        setEndpoint: () => {
          called = true;
        },
      },
      envSource("ws://127.0.0.1:4100/ws?token=abc"),
    );
    stop();
    expect(called).toBe(false);
  });
});
