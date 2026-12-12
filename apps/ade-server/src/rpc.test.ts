import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { type AdeClient, type ConnectionState, createAdeClient, localEndpoint } from "@disruptive/contracts/client";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { loadConfig, SERVER_VERSION } from "./config.ts";
import { ProviderAdapter } from "./provider/ProviderAdapter.ts";
import { type RunningServer, startServer } from "./server.ts";
import { TitleGenerator } from "./textGeneration/TitleGenerator.ts";

const TOKEN = "ab".repeat(32);
const OTHER_TOKEN = "cd".repeat(32);

let dataDir: string;
const servers: RunningServer[] = [];
const clients: AdeClient[] = [];

/** Thread titles in these tests: fixed, never a real model. */
const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Título fixo") }));

/** The agent in these tests: "not installed", so no CLI is ever started. */
const fakeProvider = Layer.succeed(
  ProviderAdapter,
  ProviderAdapter.of({
    provider: "claude",
    status: async () => ({
      claude: { installed: false, loggedIn: false, outdated: false, minVersion: "2.1.326" },
      git: { installed: true, version: "2.52.0" },
    }),
    open: () => {
      throw new Error("not installed");
    },
  }),
);

const start = async (port: number, token = TOKEN, dir = dataDir) => {
  const config = loadConfig(["--port", String(port), "--token", token, "--data-dir", dir], {
    NODE_ENV: "production",
  });
  const server = await startServer(config, { titleGenerator: fakeTitles, provider: fakeProvider });
  servers.push(server);
  return server;
};

const stop = async (server: RunningServer) => {
  servers.splice(servers.indexOf(server), 1);
  await server.close();
};

const track = (client: AdeClient) => {
  clients.push(client);
  return client;
};

/** Resolves when the client reaches `target` (or is already there). */
const reach = (client: AdeClient, target: ConnectionState, timeoutMs = 15_000) =>
  new Promise<void>((resolvePromise, reject) => {
    if (client.state.get() === target) return resolvePromise();
    const timer = setTimeout(() => {
      stopListening();
      reject(new Error(`state ${client.state.get()} never became ${target}`));
    }, timeoutMs);
    const stopListening = client.state.subscribe((state) => {
      if (state !== target) return;
      clearTimeout(timer);
      stopListening();
      resolvePromise();
    });
  });

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "disruptive-ade-rpc-test-"));
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("RPC over /ws", () => {
  test("the client calls server.info", async () => {
    const server = await start(0);
    const client = track(createAdeClient({ endpoint: localEndpoint(server.port, TOKEN) }));
    expect(client.state.get()).toBe("connecting");

    const info = await client.serverInfo();
    expect(info).toEqual({ version: SERVER_VERSION, dataDir: resolve(dataDir), platform: process.platform });
    expect(client.state.get()).toBe("open");
  }, 20_000);

  test("a wrong token never opens and keeps retrying", async () => {
    const server = await start(0);
    const client = track(
      createAdeClient({ endpoint: localEndpoint(server.port, OTHER_TOKEN), backoff: { initialMs: 20, maxMs: 50 } }),
    );
    await reach(client, "reconnecting");
    await Bun.sleep(200);
    expect(client.state.get()).not.toBe("open");
  }, 20_000);

  test("reconnects by itself when the server restarts on the same port", async () => {
    const first = await start(0);
    const port = first.port;
    const client = track(createAdeClient({ endpoint: localEndpoint(port, TOKEN) }));
    expect((await client.serverInfo()).version).toBe(SERVER_VERSION);

    const seen: ConnectionState[] = [];
    client.state.subscribe((state) => seen.push(state));

    await stop(first);
    await reach(client, "reconnecting");

    await start(port);
    await reach(client, "open");
    expect((await client.serverInfo()).version).toBe(SERVER_VERSION);
    expect(seen).toContain("reconnecting");
    expect(seen.at(-1)).toBe("open");
  }, 30_000);

  test("applies a new {port, token} when the shell restarts the server elsewhere", async () => {
    const first = await start(0);
    let endpoint = localEndpoint(first.port, TOKEN);
    const client = track(createAdeClient({ endpoint: () => endpoint }));
    await client.serverInfo();

    await stop(first);
    await reach(client, "reconnecting");

    // What the desktop adapter does on `ade-restarted`: new port and token, reconnect now.
    const second = await start(0, OTHER_TOKEN);
    endpoint = localEndpoint(second.port, OTHER_TOKEN);
    client.setEndpoint(() => endpoint);
    await reach(client, "open");
    expect((await client.serverInfo()).version).toBe(SERVER_VERSION);
  }, 30_000);

  test("project.* over the socket: typed errors, and projects survive a restart", async () => {
    const folder = join(dataDir, "workspace", "my-app");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(dataDir, "workspace", "file.txt"), "x");

    const first = await start(0);
    const client = track(createAdeClient({ endpoint: localEndpoint(first.port, TOKEN) }));
    const added = await client.run((rpc) => rpc["project.addFolder"]({ path: folder }));
    expect(added).toMatchObject({ name: "my-app", pinned: false, collapsed: false });
    const error = await client.run((rpc) =>
      Effect.flip(rpc["project.addFolder"]({ path: join(dataDir, "workspace", "file.txt") })),
    );
    expect(error._tag).toBe("NotAFolder");
    const pinned = await client.run((rpc) => rpc["project.update"]({ id: added.id, pinned: true }));
    expect(pinned.pinned).toBe(true);

    await stop(first);
    const second = await start(0);
    client.setEndpoint(localEndpoint(second.port, TOKEN));
    const listed = await client.run((rpc) => rpc["project.list"]({}));
    expect(listed.find((project) => project.id === added.id)).toEqual(pinned);
    expect(await client.run((rpc) => rpc["project.remove"]({ id: added.id }))).toEqual({});
  }, 30_000);

  test("thread.* over the socket", async () => {
    const folder = join(dataDir, "workspace", "threads-app");
    mkdirSync(folder, { recursive: true });
    const server = await start(0);
    const client = track(createAdeClient({ endpoint: localEndpoint(server.port, TOKEN) }));
    const project = await client.run((rpc) => rpc["project.addFolder"]({ path: folder }));
    const thread = await client.run((rpc) => rpc["thread.create"]({ projectId: project.id, text: "conserta o login" }));
    expect(thread).toMatchObject({
      projectId: project.id,
      title: "Título fixo",
      slug: "titulo-fixo",
      status: "idle",
      // The project path is canonical (on the Windows runner the temp dir is an 8.3 short path).
      workspace: { kind: "folder", path: project.path },
    });
    // The first message is saved and sent to the agent in the background; with no Claude Code, the
    // turn fails at once and the thread goes to `error`.
    let created = await client.run((rpc) => rpc["thread.get"]({ id: thread.id }));
    for (let i = 0; i < 200 && created.thread.status !== "error"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      created = await client.run((rpc) => rpc["thread.get"]({ id: thread.id }));
    }
    expect(created.thread.status).toBe("error");
    expect(created.messages).toMatchObject([
      { role: "user", parts: [{ type: "text", text: "conserta o login" }] },
      { role: "system", parts: [{ type: "error", kind: "not_installed" }] },
    ]);
    const send = await client.run((rpc) =>
      Effect.flip(
        rpc["message.send"]({ threadId: thread.id, parts: [{ type: "text", text: "oi" }], delivery: "auto" }),
      ),
    );
    expect(send._tag).toBe("ProviderNotInstalled");
    expect(await client.run((rpc) => rpc["turn.interrupt"]({ threadId: thread.id }))).toEqual({});
    const decide = await client.run((rpc) =>
      Effect.flip(rpc["approval.decide"]({ approvalId: "nope", decision: "approve" })),
    );
    expect(decide._tag).toBe("NotFound");
    expect(await client.run((rpc) => rpc["queue.list"]({ threadId: thread.id }))).toEqual({
      threadId: thread.id,
      queue: [],
      paused: false,
    });
    expect(await client.run((rpc) => rpc["queue.pause"]({ threadId: thread.id }))).toEqual({});
    expect(await client.run((rpc) => rpc["queue.resume"]({ threadId: thread.id }))).toEqual({});
    const removeMissing = await client.run((rpc) =>
      Effect.flip(rpc["queue.remove"]({ threadId: thread.id, queuedId: "nope" })),
    );
    expect(removeMissing._tag).toBe("NotFound");
    const sendNowMissing = await client.run((rpc) =>
      Effect.flip(rpc["queue.sendNow"]({ threadId: thread.id, queuedId: "nope" })),
    );
    expect(sendNowMissing._tag).toBe("NotFound");
    expect(await client.run((rpc) => rpc["providers.status"]({}))).toMatchObject({
      claude: { installed: false },
      git: { installed: true },
    });
    const renamed = await client.run((rpc) => rpc["thread.rename"]({ id: thread.id, title: "Login" }));
    expect(renamed.title).toBe("Login");
    const mode = await client.run((rpc) => rpc["thread.setPermissionMode"]({ id: thread.id, mode: "bypass" }));
    expect(mode.permissionMode).toBe("bypass");
    const model = await client.run((rpc) => rpc["thread.setModel"]({ id: thread.id, model: "claude-opus-5-5" }));
    expect(model.model).toBe("claude-opus-5-5");
    expect(await client.run((rpc) => rpc["thread.list"]({ projectId: project.id }))).toEqual([model]);
    expect(await client.run((rpc) => rpc["thread.get"]({ id: thread.id }))).toEqual({
      thread: model,
      messages: created.messages,
      queue: [],
      approvals: [],
    });
    const missing = await client.run((rpc) => Effect.flip(rpc["thread.get"]({ id: "nope" })));
    expect(missing._tag).toBe("NotFound");
    const noProject = await client.run((rpc) => Effect.flip(rpc["thread.create"]({ projectId: "nope", text: "x" })));
    expect(noProject._tag).toBe("NotFound");
  }, 30_000);

  test("events.subscribe over the socket: live events, then a resubscription replays from fromSeq", async () => {
    const folder = join(dataDir, "workspace", "events-app");
    mkdirSync(folder, { recursive: true });
    const server = await start(0);
    const client = track(createAdeClient({ endpoint: localEndpoint(server.port, TOKEN) }));
    await client.serverInfo();

    const take = (fromSeq: number | undefined, count: number) =>
      client.run((rpc) =>
        Stream.runCollect(Stream.take(rpc["events.subscribe"](fromSeq === undefined ? {} : { fromSeq }), count)).pipe(
          Effect.map((events) => Array.from(events)),
        ),
      );

    // Live only: the subscription must be up before the project is added.
    const liveEvents = take(undefined, 1);
    await Bun.sleep(300);
    const project = await client.run((rpc) => rpc["project.addFolder"]({ path: folder }));
    const [added] = await liveEvents;
    expect(added).toMatchObject({ type: "project.added", payload: { project: { id: project.id } } });
    const seq = added?.seq ?? 0;
    expect(seq).toBeGreaterThan(0);

    // Missed while not subscribed, then replayed from the last seq seen.
    await client.run((rpc) => rpc["project.update"]({ id: project.id, pinned: true }));
    await client.run((rpc) => rpc["project.update"]({ id: project.id, name: "Eventos" }));
    const replayed = await take(seq, 2);
    expect(replayed.map((event) => [event.seq, event.type])).toEqual([
      [seq + 1, "project.updated"],
      [seq + 2, "project.updated"],
    ]);
    expect(replayed[1]?.payload).toMatchObject({ project: { name: "Eventos", pinned: true } });
  }, 30_000);

  test("close stops reconnecting and fails pending calls", async () => {
    const server = await start(0);
    const client = createAdeClient({ endpoint: localEndpoint(server.port, OTHER_TOKEN) });
    const pending = client.serverInfo();
    await client.close();
    expect(client.state.get()).toBe("closed");
    await expect(pending).rejects.toThrow();
  }, 20_000);

  test("settings.* over the socket: validated, broadcast, applied to new projects and threads, kept", async () => {
    const dir = join(dataDir, "settings-data");
    const folder = join(dataDir, "workspace", "settings-app");
    mkdirSync(folder, { recursive: true });
    const first = await start(0, TOKEN, dir);
    const client = track(createAdeClient({ endpoint: localEndpoint(first.port, TOKEN) }));

    const initial = await client.run((rpc) => rpc["settings.get"]({}));
    expect(initial.settings).toMatchObject({
      claudeAiConnectors: false,
      defaultModel: "default",
      autoCompactPercent: 85,
    });
    expect(initial.defaults.worktreesDir).toBe(join(dir, "worktrees"));

    const events = client.run((rpc) =>
      Stream.runCollect(
        Stream.take(
          Stream.filter(rpc["events.subscribe"]({}), (event) => event.type === "settings.updated"),
          1,
        ),
      ).pipe(Effect.map((collected) => Array.from(collected))),
    );
    await Bun.sleep(300);
    const updated = await client.run((rpc) =>
      rpc["settings.update"]({ defaultModel: "sonnet", defaultEffort: "high", defaultPermissionMode: "bypass" }),
    );
    expect(updated.settings).toMatchObject({ defaultModel: "sonnet", defaultEffort: "high" });
    const [event] = await events;
    expect(event).toMatchObject({ seq: null, type: "settings.updated", payload: { settings: updated.settings } });

    const invalid = await client.run((rpc) => Effect.flip(rpc["settings.update"]({ cloneDir: "relativo" })));
    expect(invalid).toMatchObject({ _tag: "InvalidSetting", key: "cloneDir" });

    const project = await client.run((rpc) => rpc["project.addFolder"]({ path: folder }));
    expect(project.permissionModeDefault).toBe("bypass");
    const thread = await client.run((rpc) => rpc["thread.create"]({ projectId: project.id, mode: "folder" }));
    expect(thread).toMatchObject({ model: "sonnet", effort: "high", permissionMode: "bypass" });

    await stop(first);
    const second = await start(0, TOKEN, dir);
    client.setEndpoint(localEndpoint(second.port, TOKEN));
    expect((await client.run((rpc) => rpc["settings.get"]({}))).settings).toEqual(updated.settings);
  }, 30_000);
});
