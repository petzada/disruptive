import { join, resolve } from "node:path";

import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpRouter, HttpServer, UrlParams } from "effect/http";
import * as Layer from "effect/Layer";
import type { NetAddress } from "effect/net";
import * as Scope from "effect/Scope";

import * as AttachmentStore from "./attachments/AttachmentStore.ts";
import * as CommandsService from "./commands/CommandsService.ts";
import type { ServerConfig } from "./config.ts";
import * as DiffService from "./diff/DiffService.ts";
import * as FilesService from "./files/FilesService.ts";
import * as GitService from "./git/GitService.ts";
import { vaultBridgeToken } from "./github/auth.ts";
import { makeGitHubClient } from "./github/client.ts";
import * as GitHubAuth from "./github/GitHubAuth.ts";
import * as GitHubRepos from "./github/GitHubRepos.ts";
import { defaultTokenStore, type TokenStore } from "./github/keyring.ts";
import * as HandoffService from "./handoff/service.ts";
import { layerRoutes } from "./http.ts";
import * as GitHubIssues from "./issues/GitHubIssues.ts";
import { layerLogging } from "./logging.ts";
import type { CompactionSummarizer } from "./orchestration/compaction.ts";
import * as Orchestrator from "./orchestration/Orchestrator.ts";
import { layerPersistence } from "./persistence/index.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ClaudeAdapter from "./provider/claude/ClaudeAdapter.ts";
import * as ClaudeSummarizer from "./provider/claude/ClaudeSummarizer.ts";
import type { ProviderAdapter } from "./provider/ProviderAdapter.ts";
import * as PrWatcher from "./prWatch/PrWatcher.ts";
import * as SearchService from "./search/service.ts";
import * as SettingsService from "./settings/Settings.ts";
import { layerTerminalManagerBun, resolveDefaultShell } from "./terminal/index.ts";
import * as ClaudeShipTextGenerator from "./textGeneration/ClaudeShipTextGenerator.ts";
import * as ClaudeTitleGenerator from "./textGeneration/ClaudeTitleGenerator.ts";
import type { ShipTextGenerator } from "./textGeneration/ShipTextGenerator.ts";
import type { TitleGenerator } from "./textGeneration/TitleGenerator.ts";
import * as ThreadLifecycle from "./thread/lifecycle.ts";
import * as ThreadService from "./thread/ThreadService.ts";
import * as WorkspaceSearch from "./workspace/WorkspaceSearch.ts";
import * as WorktreeSetup from "./worktreeSetup/WorktreeSetup.ts";

export interface AppOptions {
  readonly now?: () => Date;
  /** Clone folder, detect roots, git environment... Defaults in `ProjectService`. */
  readonly projects?: ProjectService.ProjectServiceOptions;
  /** Default owners, API URL, `fetch`... Defaults in `GitHubRepos`. */
  readonly github?: GitHubRepos.GitHubReposOptions;
  /** Keyring with the pasted GitHub token. Default: the Credential Manager on Windows. */
  readonly keyring?: TokenStore;
  /** Worktrees folder, git limits, title wait... Defaults in `ThreadService`. */
  readonly threads?: ThreadService.ThreadServiceOptions;
  /** Thread titles. Default: Claude (`claude-haiku-5-5`) through the installed Claude Code. */
  readonly titleGenerator?: Layer.Layer<TitleGenerator>;
  /** The agent. Default: Claude Code through the Agent SDK, claude.ai connectors off. */
  readonly provider?: Layer.Layer<ProviderAdapter>;
  /** Attachments folder, interrupt timeout... Defaults in `Orchestrator`. */
  readonly orchestrator?: Orchestrator.OrchestratorOptions;
  /** Summary of a compaction. Default: Claude Haiku through the API key, else Claude Code itself. */
  readonly summarizer?: Layer.Layer<CompactionSummarizer>;
  /** Time limit of the worktree setup, its environment, fake package managers... Defaults in `WorktreeSetup`. */
  readonly worktreeSetup?: WorktreeSetup.WorktreeSetupOptions;
  /** Git limits and generation wait of `git.*`. Defaults in `GitService`. */
  readonly git?: GitService.GitServiceOptions;
  /** Git limits, debounce and patch limits of `diff.*`. Defaults in `DiffService`. */
  readonly diff?: DiffService.DiffServiceOptions;
  /** Read limit and git limits of `files.*`. Defaults in `FilesService`. */
  readonly files?: FilesService.FilesServiceOptions;
  /** Commit and PR texts. Default: Claude (`claude-haiku-5-5`) through the installed Claude Code. */
  readonly shipTextGenerator?: Layer.Layer<ShipTextGenerator>;
  /** Archiving and the cleanup after a merge (sweep period, cleanup on/off). Defaults in `ThreadLifecycle`. */
  readonly lifecycle?: ThreadLifecycle.ThreadLifecycleOptions;
  /** PR watch: interval, `onPrMerged` hook... Defaults in `PrWatcher`. */
  readonly prWatch?: PrWatcher.PrWatchOptions;
  /** Ajustes: how a shell is found on the PATH (validation). Default `Bun.which`. */
  readonly settings?: Pick<SettingsService.SettingsOptions, "which">;
  /** Engine and limits of `workspace.searchFiles`. Defaults in `WorkspaceSearch`. */
  readonly workspaceSearch?: WorkspaceSearch.WorkspaceSearchOptions;
  /** Attachments folder of `attachment.*`. Defaults in `AttachmentStore` (`layerApp`: `<dataDir>/attachments`). */
  readonly attachments?: AttachmentStore.AttachmentStoreOptions;
  /** The user's Claude folder of `commands.list`. Defaults in `CommandsService`. */
  readonly commands?: CommandsService.CommandsServiceOptions;
  /** Git and summary timeout options of `handoff.*`. Defaults in `HandoffService`. */
  readonly handoff?: HandoffService.HandoffServiceOptions;
}

/**
 * Domain services over the database: projects (and their live events), threads, git, GitHub, and the
 * orchestrator of the agent turns (building it recovers turns a previous run left `running`). One
 * GitHub client and one keyring are shared, so a token saved by `github.setToken` is seen by
 * `github.listRepos` and `project.clone` at once. On top, the worktree setup (building it marks setups a
 * previous run left `running` as `interrupted`).
 */
export const layerServices = (options: AppOptions = {}) => {
  const keyring = options.keyring ?? defaultTokenStore();
  const github = options.github ?? {};
  const client =
    github.client ??
    makeGitHubClient({
      ...(github.apiUrl === undefined ? {} : { apiUrl: github.apiUrl }),
      ...(github.fetch === undefined ? {} : { fetch: github.fetch }),
    });
  const projects = options.projects ?? {};
  const gitOptions = options.git ?? {};
  const git = GitService.layer({
    ...(options.threads?.env === undefined ? {} : { env: options.threads.env }),
    ...gitOptions,
    client: gitOptions.client ?? client,
    token: { keyring, ...(github.token ?? {}), ...(gitOptions.token ?? {}) },
  }).pipe(Layer.provide(options.shipTextGenerator ?? ClaudeShipTextGenerator.layer()));
  const prWatchOptions = options.prWatch ?? {};
  const prWatch = PrWatcher.layer({
    ...prWatchOptions,
    client: prWatchOptions.client ?? client,
    token: { keyring, ...(github.token ?? {}), ...(prWatchOptions.token ?? {}) },
  });
  // One adapter for the orchestrator (sessions) and `commands.list` (it asks the live sessions).
  const provider = options.provider ?? ClaudeAdapter.layer();
  const summarizer = options.summarizer ?? ClaudeSummarizer.layer();
  const files = FilesService.layer({
    ...(options.threads?.env === undefined ? {} : { env: options.threads.env }),
    ...options.files,
  });
  const handoffOptions = options.handoff ?? {};
  const handoff = HandoffService.layer({
    ...(options.threads?.env === undefined ? {} : { env: options.threads.env }),
    ...handoffOptions,
    token: { keyring, ...(github.token ?? {}), ...(handoffOptions.token ?? {}) },
  }).pipe(Layer.provide(summarizer));
  return Layer.mergeAll(prWatch, files, handoff).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        WorktreeSetup.layer(options.worktreeSetup).pipe(
          Layer.provideMerge(
            Orchestrator.layer(options.orchestrator).pipe(Layer.provide(Layer.merge(provider, summarizer))),
          ),
        ),
        CommandsService.layer(options.commands).pipe(Layer.provide(provider)),
        git,
        DiffService.layer({
          ...(options.threads?.env === undefined ? {} : { env: options.threads.env }),
          ...options.diff,
        }),
        SearchService.layer.pipe(
          Layer.provideMerge(
            WorkspaceSearch.layer({
              ...(options.threads?.env === undefined ? {} : { env: options.threads.env }),
              ...options.workspaceSearch,
            }),
          ),
        ),
        AttachmentStore.layer({
          ...(options.orchestrator?.attachmentsDir === undefined
            ? {}
            : { attachmentsDir: options.orchestrator.attachmentsDir }),
          ...options.attachments,
        }),
      ),
    ),
    Layer.provideMerge(
      ThreadService.layer(options.threads).pipe(Layer.provide(options.titleGenerator ?? ClaudeTitleGenerator.layer())),
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectService.layer({
          ...projects,
          token: { keyring, ...(github.token ?? {}), ...(projects.token ?? {}) },
        }),
        GitHubRepos.layer({ ...github, client, token: { keyring, ...(github.token ?? {}) } }),
        GitHubAuth.layer({ client, keyring, ...(github.token === undefined ? {} : { token: github.token }) }),
        GitHubIssues.layer({ client, token: { keyring, ...(github.token ?? {}) } }),
      ),
    ),
  );
};

/** TCP port of a listening address, if it has one. */
export const portOf = (address: NetAddress.SocketAddress): number | undefined =>
  address._tag === "UnixPathAddress" ? undefined : address.port;

/** Seconds Bun waits for in-flight requests on shutdown. */
const GRACEFUL_SHUTDOWN = "3 seconds";

/** HTTP + WebSocket server on `127.0.0.1:<port>`, with the routes. */
export const layerServer = (config: ServerConfig) =>
  HttpRouter.serve(
    layerRoutes({
      token: config.token,
      bridge: config.vaultBridge,
      info: { version: config.version, dataDir: resolve(config.dataDir), platform: process.platform },
    }),
    {
      disableListenLog: true,
    },
  ).pipe(
    Layer.provideMerge(
      BunHttpServer.layer({
        hostname: config.host,
        port: config.port,
        gracefulShutdownTimeout: GRACEFUL_SHUTDOWN,
      }),
    ),
    // Error reports and spans redact `?token=`. The request logger already logs the path only.
    Layer.provide(Layer.succeed(UrlParams.CurrentRedactedNames, ["token"])),
  );

/** Logs the start (without the token) and the stop of the server. */
const layerLifecycleLog = (config: ServerConfig) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer;
      const port = portOf(server.address);
      yield* Effect.logInfo("server.started").pipe(
        Effect.annotateLogs({ version: config.version, host: config.host, port, pid: process.pid }),
      );
      yield* Effect.addFinalizer(() => Effect.logInfo("server.stopped"));
    }),
  );

/**
 * The whole app: database (opened and migrated first), terminals, server, lifecycle log and the daily
 * JSON logger. If the database cannot be opened, the server does not start. Stopping the app kills
 * every terminal. The thread life cycle (archive, cleanup) sits over the services and the terminals.
 */
export const layerApp = (config: ServerConfig, options: AppOptions = {}) => {
  const logging = layerLogging({
    logDir: config.logDir,
    secrets: [config.token, ...(config.vaultBridge ? [config.vaultBridge.token] : [])],
    console: !config.production,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  const github: GitHubRepos.GitHubReposOptions | undefined =
    config.vaultBridge === undefined
      ? options.github
      : {
          ...options.github,
          token: {
            vaultToken: vaultBridgeToken(config.vaultBridge),
            ...(options.github?.token ?? {}),
          },
        };
  const threads = { worktreesDir: join(config.dataDir, "worktrees"), ...options.threads };
  // A merged PR (PR watch) runs the worktree cleanup of the life cycle, plus any hook of the caller.
  const merged = ThreadLifecycle.onPrMergedHook();
  const callerHook = options.prWatch?.onPrMerged;
  const prWatch: PrWatcher.PrWatchOptions = {
    ...options.prWatch,
    onPrMerged: async (threadId) => {
      await merged.onPrMerged(threadId);
      if (callerHook !== undefined) await callerHook(threadId);
    },
  };
  // Ajustes (1.8.2): read from the database before the services, which consult them when they act.
  const cloneDir = options.projects?.defaultCloneDir ?? ProjectService.defaultCloneDir();
  const settings = SettingsService.layer({
    ...options.settings,
    defaults: {
      worktreesDir: threads.worktreesDir,
      cloneDir,
      detectRoots: options.projects?.detectRoots ?? ProjectService.defaultDetectRoots(cloneDir),
      terminalShell: resolveDefaultShell().shell,
    },
  });
  return layerLifecycleLog(config).pipe(
    Layer.provideMerge(layerServer(config)),
    Layer.provideMerge(merged.bind),
    Layer.provideMerge(
      ThreadLifecycle.layer({
        worktreesDir: threads.worktreesDir,
        ...(threads.env === undefined ? {} : { env: threads.env }),
        ...options.lifecycle,
      }),
    ),
    Layer.provideMerge(layerTerminalManagerBun()),
    Layer.provideMerge(
      layerServices({
        ...options,
        ...(github === undefined ? {} : { github }),
        threads,
        prWatch,
        orchestrator: { attachmentsDir: join(config.dataDir, "attachments"), ...options.orchestrator },
      }),
    ),
    Layer.provideMerge(settings),
    Layer.provideMerge(layerPersistence(config.dataDir)),
    Layer.provideMerge(logging),
  );
};

export interface RunningServer {
  readonly port: number;
  readonly url: string;
  readonly close: () => Promise<void>;
}

/** Starts the app outside `runMain` (tests, embedding). `close` releases everything. */
export async function startServer(config: ServerConfig, options: AppOptions = {}): Promise<RunningServer> {
  const scope = Effect.runSync(Scope.make());
  try {
    const context = await Effect.runPromise(Layer.buildWithScope(layerApp(config, options), scope));
    const server = Context.get(context, HttpServer.HttpServer);
    const port = portOf(server.address);
    if (port === undefined) throw new Error("expected a TCP address");
    return {
      port,
      url: `http://${config.host}:${port}`,
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    };
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }
}
