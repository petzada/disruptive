import { describe, expect, test } from "bun:test";

import type { AdeEvent, AdeRpcClient } from "@disruptive/contracts";
import { type ConnectionState, makeObservable } from "@disruptive/contracts/client";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { followEvents } from "../src/lib/ade/events.ts";

/** A fake server: each `events.subscribe` gets its own queue, which the test fills and closes. */
function fakeServer() {
  const state = makeObservable<ConnectionState>("open");
  const subscriptions: { payload: { fromSeq?: number }; queue: Queue.Queue<AdeEvent, Error> }[] = [];
  const rpc = {
    "events.subscribe": (payload: { fromSeq?: number }) =>
      Stream.unwrap(
        Effect.map(Queue.unbounded<AdeEvent, Error>(), (queue) => {
          subscriptions.push({ payload, queue });
          return Stream.fromQueue(queue);
        }),
      ),
  } as unknown as AdeRpcClient;
  return {
    client: { state, client: Effect.succeed(rpc) },
    state,
    subscriptions,
    push: (index: number, event: AdeEvent) => {
      const sub = subscriptions[index];
      if (sub === undefined) throw new Error(`no subscription ${index}`);
      Queue.offerUnsafe(sub.queue, event);
    },
    drop: (index: number) => {
      const sub = subscriptions[index];
      if (sub !== undefined) Effect.runSync(Queue.fail(sub.queue, new Error("socket closed")));
    },
  };
}

const durable = (seq: number, type = "project.updated"): AdeEvent => ({ seq, at: "", type, payload: { n: seq } });
const ephemeral = (type = "clone.progress"): AdeEvent => ({ seq: null, at: "", type, payload: {} });

const waitFor = async (check: () => boolean, timeout = 2000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("waitFor: timed out");
    await Bun.sleep(5);
  }
};

const describeEvent = (event: AdeEvent) => `${event.seq ?? "-"}:${event.type}`;

describe("followEvents", () => {
  test("first connection: live only, loads the snapshot and holds events until it is in", async () => {
    const server = fakeServer();
    const seen: string[] = [];
    let releaseSnapshot: () => void = () => {};
    let snapshots = 0;
    const follower = followEvents(server.client, {
      onEvent: (event) => seen.push(describeEvent(event)),
      resync: () => {
        snapshots += 1;
        return new Promise<void>((resolve) => {
          releaseSnapshot = () => {
            seen.push("snapshot");
            resolve();
          };
        });
      },
    });
    await waitFor(() => server.subscriptions.length === 1 && snapshots === 1);
    expect(server.subscriptions[0]?.payload).toEqual({});

    server.push(0, durable(7));
    server.push(0, ephemeral());
    await Bun.sleep(20);
    expect(seen).toEqual([]);

    releaseSnapshot();
    await waitFor(() => seen.length === 3);
    server.push(0, durable(8));
    await waitFor(() => seen.length === 4);
    expect(seen).toEqual(["snapshot", "7:project.updated", "-:clone.progress", "8:project.updated"]);
    expect(follower.lastSeq()).toBe(8);
    follower.stop();
  });

  test("after a reconnection it asks for fromSeq, needs no snapshot and drops duplicates", async () => {
    const server = fakeServer();
    const seen: string[] = [];
    let snapshots = 0;
    const follower = followEvents(server.client, {
      onEvent: (event) => seen.push(describeEvent(event)),
      resync: async () => {
        snapshots += 1;
      },
    });
    await waitFor(() => server.subscriptions.length === 1);
    server.push(0, durable(3));
    await waitFor(() => seen.length === 1);

    // The socket drops and comes back.
    server.state.set("reconnecting");
    server.drop(0);
    await Bun.sleep(20);
    server.state.set("open");
    await waitFor(() => server.subscriptions.length === 2);
    expect(server.subscriptions[1]?.payload).toEqual({ fromSeq: 3 });

    server.push(1, durable(3));
    server.push(1, durable(4, "thread.created"));
    await waitFor(() => seen.length === 2);
    expect(seen).toEqual(["3:project.updated", "4:thread.created"]);
    expect(snapshots).toBe(1);
    follower.stop();
  });

  test("without any durable event seen, a reconnection loads the snapshot again", async () => {
    const server = fakeServer();
    let snapshots = 0;
    const follower = followEvents(server.client, {
      onEvent: () => {},
      resync: async () => {
        snapshots += 1;
      },
    });
    await waitFor(() => snapshots === 1);
    server.state.set("reconnecting");
    server.drop(0);
    await Bun.sleep(20);
    server.state.set("open");
    await waitFor(() => server.subscriptions.length === 2 && snapshots === 2);
    expect(server.subscriptions[1]?.payload).toEqual({});
    follower.stop();
  });
});
