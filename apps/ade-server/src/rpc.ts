/**
 * RPC handlers of the ade-server and the per-connection RPC server on the `/ws` socket.
 *
 * Port of T3 Code's `apps/server/src/ws.ts` (one `RpcServer` per WebSocket, built from
 * `makeProtocolWithHttpEffectWebsocket`, with the socket wrapped by the heartbeat), pruned: no
 * sessions, scopes, analytics, ack windows or frame splitting.
 */
import { randomUUID } from "node:crypto";

import { AdeRpcGroup, type ServerInfo } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import { HttpServerRequest, type HttpServerResponse } from "effect/http";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { AttachmentStore } from "./attachments/AttachmentStore.ts";
import { CommandsService } from "./commands/CommandsService.ts";
import { checkConnection } from "./connections.ts";
import { DiffService } from "./diff/DiffService.ts";
import { subscribeFrom } from "./events/EventFeed.ts";
import { FilesService } from "./files/FilesService.ts";
import { GitService } from "./git/GitService.ts";
import type { VaultBridgeConfig } from "./github/auth.ts";
import { GitHubAuth } from "./github/GitHubAuth.ts";
import { GitHubRepos } from "./github/GitHubRepos.ts";
import { HandoffService } from "./handoff/service.ts";
import { GitHubIssues } from "./issues/GitHubIssues.ts";
import { Orchestrator } from "./orchestration/Orchestrator.ts";
import { EventStore } from "./persistence/EventStore.ts";
import { ProjectEvents } from "./project/ProjectEvents.ts";
import { ProjectService } from "./project/ProjectService.ts";
import { PrWatcher } from "./prWatch/PrWatcher.ts";
import { SearchService } from "./search/service.ts";
import { SettingsService } from "./settings/Settings.ts";
import { withSocketHeartbeat } from "./socketHeartbeat.ts";
import { makeTerminalHandlers } from "./terminal/rpcHandlers.ts";
import { shellArgsFor } from "./terminal/shell.ts";
import { ThreadLifecycle } from "./thread/lifecycle.ts";
import { messageParts, ThreadService } from "./thread/ThreadService.ts";
import { WorkspaceSearch } from "./workspace/WorkspaceSearch.ts";
import { WorktreeSetup } from "./worktreeSetup/WorktreeSetup.ts";

/** Handlers of every RPC in `AdeRpcGroup`. Built once per server; they close over the services. */
export const rpcHandlers = (info: ServerInfo, bridge?: VaultBridgeConfig) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService;
    const github = yield* GitHubRepos;
    const githubAuth = yield* GitHubAuth;
    const issues = yield* GitHubIssues;
    const threads = yield* ThreadService;
    const store = yield* EventStore;
    const live = yield* ProjectEvents;
    const git = yield* GitService;
    const diff = yield* DiffService;
    const files = yield* FilesService;
    const orchestrator = yield* Orchestrator;
    const prWatch = yield* PrWatcher;
    const setup = yield* WorktreeSetup;
    const workspace = yield* WorkspaceSearch;
    const terminal = yield* makeTerminalHandlers;
    const lifecycle = yield* ThreadLifecycle;
    const settings = yield* SettingsService;
    const attachments = yield* AttachmentStore;
    const commands = yield* CommandsService;
    const handoff = yield* HandoffService;
    const search = yield* SearchService;
    return yield* AdeRpcGroup.toHandlers({
      "connections.check": ({ provider }) => checkConnection(provider, { bridge }),
      "server.info": () => Effect.succeed(info),
      "project.list": () => projects.list,
      "project.addFolder": ({ path }) => projects.addFolder(path),
      "project.clone": (input) => projects.clone(input),
      "project.cancelClone": ({ repo }) => projects.cancelClone(repo).pipe(Effect.map((cancelled) => ({ cancelled }))),
      "project.defaults": () => projects.defaults,
      "project.detect": (input) => projects.detect(input),
      "project.update": (input) => projects.update(input),
      "project.remove": ({ id }) => projects.remove(id).pipe(Effect.as({})),
      "github.listRepos": ({ owner }) => github.listRepos(owner),
      "github.authStatus": () => githubAuth.status,
      "github.setToken": ({ token }) => githubAuth.setToken(token),
      "github.clearToken": () => githubAuth.clearToken,
      "github.listIssues": (input) => issues.listIssues(input),
      "github.getIssue": (input) => issues.getIssue(input),
      "thread.list": (input) => threads.list(input),
      // The worktree setup runs first (in the background); then the first message goes to the agent.
      // The images of the draft ("Nova thread") move to the thread before that.
      "thread.create": (input) =>
        threads.create(input).pipe(
          Effect.tap((thread) => attachments.claim(thread.id, messageParts(input))),
          Effect.tap((thread) => setup.start(thread, messageParts(input))),
        ),
      // While the setup runs, its output so far comes from memory.
      "thread.get": ({ id }) =>
        threads.get(id).pipe(
          Effect.map((detail) => {
            const live = setup.liveOutput(id);
            const withSetup = live === undefined ? detail : { ...detail, setupOutput: live };
            return orchestrator.isCompacting(id) ? { ...withSetup, compacting: true } : withSetup;
          }),
        ),
      "thread.rename": (input) => threads.rename(input),
      "thread.setPermissionMode": (input) => threads.setPermissionMode(input),
      "thread.setModel": (input) => threads.setModel(input),
      "thread.rerunSetup": ({ id }) => setup.rerun(id),
      "thread.skipSetup": ({ id }) => setup.skip(id),
      "thread.archive": (input) => lifecycle.archive(input).pipe(Effect.as({})),
      "thread.unarchive": ({ id }) => lifecycle.unarchive({ id }).pipe(Effect.map((reopened) => reopened.thread)),
      "thread.keepWorktree": ({ id }) => lifecycle.keepWorktree(id),
      "thread.cleanup": () => lifecycle.sweep,
      "thread.compact": ({ threadId }) => orchestrator.compact(threadId).pipe(Effect.as({})),
      "events.subscribe": ({ fromSeq }) => subscribeFrom(store, live, fromSeq),
      // The agent waits for the setup (spec m1/02 §Criação item 8). An archived thread is reopened first
      // (spec m1/02 §Ciclo de vida); while its setup runs, the message is held and goes after it.
      "message.send": (input) =>
        Effect.gen(function* () {
          const thread = yield* threads.find(input.threadId);
          if (thread.status === "archived") {
            const reopened = yield* lifecycle.unarchive({ id: thread.id, pending: input.parts });
            if (reopened.held) return { messageId: randomUUID(), queued: true };
          }
          yield* setup.guardSend(input.threadId);
          return yield* orchestrator.send(input);
        }),
      "turn.interrupt": ({ threadId }) => orchestrator.interrupt(threadId).pipe(Effect.as({})),
      "queue.list": ({ threadId }) => orchestrator.queueList(threadId),
      "queue.edit": (input) => orchestrator.queueEdit(input).pipe(Effect.as({})),
      "queue.remove": (input) => orchestrator.queueRemove(input).pipe(Effect.as({})),
      "queue.reorder": (input) => orchestrator.queueReorder(input).pipe(Effect.as({})),
      "queue.pause": ({ threadId }) => orchestrator.queuePause(threadId).pipe(Effect.as({})),
      "queue.resume": ({ threadId }) => orchestrator.queueResume(threadId).pipe(Effect.as({})),
      "queue.sendNow": (input) =>
        setup.guardSend(input.threadId).pipe(Effect.andThen(orchestrator.queueSendNow(input))),
      "approval.decide": (input) => orchestrator.decide(input).pipe(Effect.as({})),
      "providers.status": ({ refresh }) => orchestrator.status(refresh ?? false),
      ...terminal,
      // The shell of Ajustes (1.8.2), when one is set; else the manager's default.
      "terminal.create": (input) => {
        const shell = settings.current().terminalShell;
        if (shell === null) return terminal["terminal.create"](input);
        const withShell = { ...input, shell: { shell, args: shellArgsFor(shell) } };
        return terminal["terminal.create"](withShell);
      },
      "settings.get": () => settings.get,
      "settings.update": (patch) =>
        settings.update(patch).pipe(Effect.tap((state) => live.publishEphemeral("settings.updated", state))),
      "git.status": ({ threadId }) => git.status(threadId),
      "git.prepareShip": ({ threadId }) => git.prepareShip(threadId),
      "git.commit": (input) => git.commit(input),
      "git.push": ({ threadId }) => git.push(threadId).pipe(Effect.as({})),
      "git.createPr": (input) => git.createPr(input),
      "git.shipIt": (input) => git.shipIt(input),
      "pr.status": ({ threadId }) => prWatch.status(threadId),
      "pr.openForReview": prWatch.review.openForReview,
      "pr.getReview": ({ threadId }) => prWatch.review.getReview(threadId),
      "pr.submitReview": prWatch.review.submitReview,
      "pr.merge": prWatch.review.merge,
      "pr.fixFailures": ({ threadId }) => prWatch.fixFailures(threadId),
      "diff.get": (input) => diff.get(input),
      "diff.discardFile": (input) => diff.discardFile(input).pipe(Effect.as({})),
      "files.tree": (input) => files.tree(input),
      "files.read": (input) => files.read(input),
      "files.write": (input) => files.write(input),
      "workspace.searchFiles": (input) => workspace.search(input),
      "attachment.upload": (input) => attachments.upload(input),
      "attachment.get": (input) => attachments.get(input),
      "commands.list": (input) => commands.list(input),
      "handoff.prepare": ({ threadId }) => handoff.prepare(threadId),
      "handoff.pushBranch": (input) => handoff.pushBranch(input),
      "handoff.readExcerpts": (input) => handoff.readExcerpts(input),
      "handoff.recordSent": (input) => handoff.recordSent(input),
      "search.query": (input) => search.query(input),
    });
  });

export type RpcHandlers = Effect.Success<ReturnType<typeof rpcHandlers>>;

const RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

/**
 * Upgrades the current request to a WebSocket and serves `AdeRpcGroup` on it until it closes.
 * JSON serialization: the heartbeat frame (`{"_tag":"Pong"}`) and T3's client pings are JSON text,
 * the socket is loopback only, and frames stay readable in the devtools.
 */
export const serveRpcConnection = (
  handlers: RpcHandlers,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> =>
  Effect.scoped(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
      yield* RpcServer.make(AdeRpcGroup, RPC_SERVER_OPTIONS).pipe(
        Effect.provideService(RpcServer.Protocol, protocol),
        Effect.provideContext(handlers),
        Effect.forkScoped,
      );
      // The RPC protocol upgrades the request itself, so the heartbeat wraps the socket through it.
      const withHeartbeat: HttpServerRequest.HttpServerRequest = Object.create(request, {
        upgrade: { value: Effect.map(request.upgrade, withSocketHeartbeat) },
      });
      return yield* httpEffect.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, withHeartbeat));
    }),
  ).pipe(Effect.provide(RpcSerialization.layerJson));
