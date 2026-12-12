import { describe, expect, test } from "bun:test";
import type { AdeRpcClient, Terminal, TerminalEvent } from "@disruptive/contracts";
import { type ConnectionState, makeObservable } from "@disruptive/contracts/client";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { createOutputRouter, followTerminals, TERMINAL_RESET } from "../src/lib/terminal/session.ts";

/** A fake server: each `terminal.subscribe` gets its own queue; `terminal.list` answers `terminals`. */
function fakeServer(terminals: () => Terminal[]) {
  const state = makeObservable<ConnectionState>("open");
  const queues: Queue.Queue<TerminalEvent, Error>[] = [];
  let lists = 0;
  const rpc = {
    "terminal.subscribe": () =>
      Stream.unwrap(
        Effect.map(Queue.unbounded<TerminalEvent, Error>(), (queue) => {
          queues.push(queue);
          return Stream.fromQueue(queue);
        }),
      ),
  } as unknown as AdeRpcClient;
  const client = {
    state,
    client: Effect.succeed(rpc),
    run: async <A>(f: (client: AdeRpcClient) => unknown): Promise<A> => {
      // Only terminal.list goes through `run` here.
      void f;
      lists += 1;
      return terminals() as A;
    },
  } as unknown as Parameters<typeof followTerminals>[0];
  return {
    client,
    state,
    queues,
    lists: () => lists,
    push: (index: number, event: TerminalEvent) => {
      const queue = queues[index];
      if (queue === undefined) throw new Error(`no subscription ${index}`);
      Queue.offerUnsafe(queue, event);
    },
    drop: (index: number) => {
      const queue = queues[index];
      if (queue !== undefined) Effect.runSync(Queue.fail(queue, new Error("socket closed")));
    },
  };
}

const waitFor = async (check: () => boolean, timeout = 2000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("waitFor: timed out");
    await Bun.sleep(5);
  }
};

const terminal = (id: string): Terminal => ({ id, title: id, cwd: `/x/${id}`, cols: 80, rows: 24, status: "running" });

describe("followTerminals", () => {
  test("subscribes, then lists; events flow live", async () => {
    let open = [terminal("a")];
    const server = fakeServer(() => open);
    const lists: string[][] = [];
    const events: string[] = [];
    const follower = followTerminals(server.client, {
      onList: (terminals) => lists.push(terminals.map((t) => t.id)),
      onEvent: (event) => events.push(`${event.type}:${event.id}`),
    });
    await waitFor(() => server.queues.length === 1 && lists.length === 1);
    expect(lists).toEqual([["a"]]);

    server.push(0, { type: "terminal.output", id: "a", data: "hi" });
    server.push(0, { type: "terminal.exited", id: "a", exitCode: 0 });
    await waitFor(() => events.length === 2);
    expect(events).toEqual(["terminal.output:a", "terminal.exited:a"]);

    // The socket drops and comes back (or the page reloads): subscribe again and list again.
    open = [terminal("a"), terminal("b")];
    server.state.set("reconnecting");
    server.drop(0);
    server.state.set("open");
    await waitFor(() => server.queues.length === 2 && lists.length === 2);
    expect(lists[1]).toEqual(["a", "b"]);
    follower.stop();
  });

  test("stop ends the subscription and ignores later connections", async () => {
    const server = fakeServer(() => []);
    const follower = followTerminals(server.client, { onList: () => {}, onEvent: () => {} });
    await waitFor(() => server.queues.length === 1);
    follower.stop();
    server.state.set("reconnecting");
    server.state.set("open");
    await Bun.sleep(30);
    expect(server.queues.length).toBe(1);
  });
});

describe("output router", () => {
  test("delivers straight to an attached sink", () => {
    const router = createOutputRouter();
    const seen: string[] = [];
    const detach = router.attach("a", (data) => seen.push(data));
    router.deliver("a", "one");
    router.deliver("b", "other");
    expect(seen).toEqual(["one"]);
    detach();
    router.deliver("a", "two");
    expect(seen).toEqual(["one"]);
  });

  test("a snapshot replaces the buffer of a terminal without a surface", () => {
    const router = createOutputRouter();
    router.deliver("a", "stale");
    router.snapshot("a", "PS C:\\> ping\r\n");
    router.deliver("a", "live");
    const seen: string[] = [];
    router.attach("a", (data) => seen.push(data));
    expect(seen).toEqual(["PS C:\\> ping\r\nlive"]);
  });

  test("a snapshot for a mounted surface resets it before writing, so nothing shows twice", () => {
    const router = createOutputRouter();
    const seen: string[] = [];
    router.attach("a", (data) => seen.push(data));
    router.deliver("a", "old");
    router.snapshot("a", "old");
    expect(seen).toEqual(["old", `${TERMINAL_RESET}old`]);
  });

  test("buffers output until the surface attaches, then flushes it first", () => {
    const router = createOutputRouter();
    router.deliver("a", "PS C:\\> ");
    router.deliver("a", "dir");
    const seen: string[] = [];
    router.attach("a", (data) => seen.push(data));
    router.deliver("a", "\r\n");
    expect(seen).toEqual(["PS C:\\> dir", "\r\n"]);
  });

  test("keeps only the newest output past the limit, and forgets closed terminals", () => {
    const router = createOutputRouter(5);
    router.deliver("a", "1234");
    router.deliver("a", "5678");
    const seen: string[] = [];
    router.attach("a", (data) => seen.push(data));
    expect(seen).toEqual(["45678"]);

    router.deliver("b", "x");
    router.forget("b");
    const other: string[] = [];
    router.attach("b", (data) => other.push(data));
    expect(other).toEqual([]);
  });

  test("an old detach does not remove a newer sink", () => {
    const router = createOutputRouter();
    const first: string[] = [];
    const second: string[] = [];
    const detachFirst = router.attach("a", (data) => first.push(data));
    router.attach("a", (data) => second.push(data));
    detachFirst();
    router.deliver("a", "z");
    expect(second).toEqual(["z"]);
    expect(first).toEqual([]);
  });
});
