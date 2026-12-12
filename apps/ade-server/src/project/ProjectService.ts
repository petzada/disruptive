/**
 * Projects: folders on the PC the ADE works in (ADR 0003 §Projetos, spec m1/01).
 *
 * The `projects` table is the projection; every change also appends `project.added`,
 * `project.updated` or `project.removed` to the `EventStore` in the same transaction, and then is
 * broadcast by `ProjectEvents` for the future `events.subscribe`.
 *
 * Inspired by T3 Code (v0.1.15, apps/server/src/project/ProjectService.ts: idempotent add by
 * normalized path; ProjectCloneTracker.ts: clone with progress), rewritten without T3's
 * orchestration, cloud, favicons, imported sessions, setup scripts or tracked folders.
 */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  Busy,
  Cancelled,
  type CloneProgress,
  DestinationExists,
  type DetectedProject,
  GitError,
  type GitHubAuthMissing,
  NetworkError,
  NotAFolder,
  NotFound,
  type PermissionMode,
  type Project,
  type ProjectDefaults,
} from "@disruptive/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { type GitHubTokenSource, resolveGitHubToken } from "../github/auth.ts";
import { EventStore } from "../persistence/EventStore.ts";
import * as SettingsService from "../settings/Settings.ts";
import { isNetworkFailure, parseCloneTarget } from "./cloneTarget.ts";
import { DEFAULT_DETECT_DEPTH, DEFAULT_DETECT_TIMEOUT_MS, detectRepositories } from "./detect.ts";
import { cloneRepository, type Env, type GitResult, gitHubAuthEnv, readGitInfo } from "./git.ts";
import { applyAutoCollapse, compareProjects } from "./ordering.ts";
import { type ProjectEvent, ProjectEvents, layer as ProjectEventsLayer } from "./ProjectEvents.ts";
import { absolutePath, folderName, pathKey } from "./paths.ts";

export interface ProjectServiceOptions {
  /** Where `project.clone` puts repositories without `parentDir`. Default `C:\dev` (`~/dev` off Windows). */
  readonly defaultCloneDir?: string;
  /** Folders `project.detect` scans without `roots`. Default Desktop, Documents and the clone folder. */
  readonly detectRoots?: ReadonlyArray<string>;
  readonly detectDepth?: number;
  /** `project.detect` stops walking after this and returns what it found. Default 4 s (spec: under 5 s). */
  readonly detectTimeoutMs?: number;
  /** Clone URL of `owner/name`. Default `https://github.com/<owner>/<name>.git`. */
  readonly cloneUrl?: (repo: string) => string;
  /** GitHub token sources for `project.clone` (env > gh > keyring; the server passes the shared keyring). */
  readonly token?: GitHubTokenSource;
  /** Environment of the git processes. Default `process.env`. */
  readonly env?: Env;
  readonly platform?: NodeJS.Platform;
  /**
   * Runs before `project.remove`. Hook for the threads (M1): refuse, or ask the UI to confirm, while
   * threads of the project are running. Today nothing blocks a removal.
   */
  readonly beforeRemove?: (project: Project) => Effect.Effect<void, never>;
}

export interface ProjectUpdate {
  readonly id: string;
  readonly pinned?: boolean;
  readonly collapsed?: boolean;
  readonly name?: string;
  readonly permissionModeDefault?: PermissionMode;
}

export interface ProjectServiceShape {
  /** Every project, pinned first (in pin order), then by activity. Applies the 7-day auto-collapse. */
  readonly list: Effect.Effect<ReadonlyArray<Project>>;
  /** Adds a folder. The same folder (any case or slashes on Windows) returns the existing project. */
  readonly addFolder: (path: string) => Effect.Effect<Project, NotAFolder>;
  /**
   * Clones `owner/name` (or a clone URL) into `<parentDir>/<name>` and adds it, sending `clone.progress`
   * meanwhile. Interrupting it (or `cancelClone`) kills git and removes the half-made folder.
   */
  readonly clone: (input: {
    readonly repo: string;
    readonly parentDir?: string;
  }) => Effect.Effect<
    Project,
    GitHubAuthMissing | GitError | NotAFolder | DestinationExists | NetworkError | Cancelled | Busy
  >;
  /** Stops the running clone of `repo`. `false` when there is none. */
  readonly cancelClone: (repo: string) => Effect.Effect<boolean>;
  /** The clone folder and the detect roots the dialogs start from. */
  readonly defaults: Effect.Effect<ProjectDefaults>;
  /** Git repositories under `roots` that are not projects yet. */
  readonly detect: (input: { readonly roots?: ReadonlyArray<string> }) => Effect.Effect<ReadonlyArray<DetectedProject>>;
  readonly update: (input: ProjectUpdate) => Effect.Effect<Project, NotFound>;
  /** Forgets the project. Never touches the disk. */
  readonly remove: (id: string) => Effect.Effect<void, NotFound>;
  /** Moves `lastActivityAt` forward (threads call it on new activity). Expands nothing by itself. */
  readonly recordActivity: (id: string, at?: string) => Effect.Effect<void, NotFound>;
}

export class ProjectService extends Context.Service<ProjectService, ProjectServiceShape>()(
  "disruptive/ade/ProjectService",
) {}

/** Default clone folder: `C:\dev` on Windows, `~/dev` elsewhere. */
export function defaultCloneDir(platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  return platform === "win32" ? "C:\\dev" : join(home, "dev");
}

/** Default detect roots: Desktop, Documents and the clone folder. */
export function defaultDetectRoots(cloneDir: string, home: string = homedir()): ReadonlyArray<string> {
  return [join(home, "Desktop"), join(home, "Documents"), cloneDir];
}

/** What is at a clone destination: nothing, an empty folder, a clone, or something else. */
async function inspectDestination(dest: string): Promise<"missing" | "empty" | "repository" | "occupied"> {
  const info = await stat(dest).catch(() => undefined);
  if (info === undefined) return "missing";
  if (!info.isDirectory()) return "occupied";
  const gitDir = await stat(join(dest, ".git")).catch(() => undefined);
  if (gitDir?.isDirectory() === true) return "repository";
  const entries = await readdir(dest).catch(() => ["?"]);
  return entries.length === 0 ? "empty" : "occupied";
}

/**
 * Removes a half-made clone: the folder when the clone created it, else only what is inside (it was an
 * empty folder before). Windows may hold files for a moment after git is killed: retries.
 */
async function removeHalfClone(dir: string, created: boolean): Promise<void> {
  const remove = (path: string) =>
    rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  if (created) return remove(dir);
  const entries = await readdir(dir).catch(() => []);
  await Promise.all(entries.map((entry) => remove(join(dir, entry))));
}

/** Hides the token (and its Basic form) in git output. */
function scrub(text: string, token: string | undefined): string {
  if (token === undefined || token === "") return text;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return text.replaceAll(token, "***").replaceAll(basic, "***");
}

interface ProjectRow {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly path_key: string | null;
  readonly default_branch: string | null;
  readonly remote_url: string | null;
  readonly pinned: number;
  readonly pinned_at: string | null;
  readonly collapsed: number;
  readonly auto_collapsed_activity_at: string | null;
  readonly permission_mode_default: PermissionMode;
  readonly last_activity_at: string;
  readonly created_at: string;
}

const toProject = (row: ProjectRow): Project => ({
  id: row.id,
  name: row.name,
  path: row.path,
  ...(row.default_branch === null ? {} : { defaultBranch: row.default_branch }),
  ...(row.remote_url === null ? {} : { remoteUrl: row.remote_url }),
  pinned: row.pinned === 1,
  collapsed: row.collapsed === 1,
  permissionModeDefault: row.permission_mode_default,
  lastActivityAt: row.last_activity_at,
  createdAt: row.created_at,
});

const sortable = (row: ProjectRow) => ({
  pinned: row.pinned === 1,
  pinnedAt: row.pinned_at,
  lastActivityAt: row.last_activity_at,
  createdAt: row.created_at,
  name: row.name,
});

/** The real casing of an existing path on disk (Windows paths typed in lowercase, for example). */
const canonicalPath = (path: string) =>
  Effect.sync(() => {
    try {
      return realpathSync.native(path);
    } catch {
      return path;
    }
  });

export const make = (options: ProjectServiceOptions = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* EventStore;
    const events = yield* ProjectEvents;

    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const fallbackCloneDir = options.defaultCloneDir ?? defaultCloneDir(platform);
    // Ajustes (1.8.2): clone folder, detect roots and the permission default of new projects.
    const settings = yield* SettingsService.optional;
    const cloneUrl = options.cloneUrl ?? ((repo: string) => `https://github.com/${repo}.git`);

    /**
     * The one place that decides the clone folder and the detect roots: the setting, else the option, else
     * the defaults (Desktop, Documents and the current clone folder). The dialogs ask `project.defaults`.
     */
    const resolveDefaults: Effect.Effect<ProjectDefaults> = Effect.sync(() => {
      const current = settings?.current();
      const cloneDir = current?.cloneDir ?? fallbackCloneDir;
      const detectRoots = current?.detectRoots ?? options.detectRoots ?? defaultDetectRoots(cloneDir);
      return { cloneDir, detectRoots: [...detectRoots] };
    });

    /** Clones running now, by the `repo` the UI sent, with the `pathKey` of their destination. */
    const running = new Map<string, { readonly controller: AbortController; readonly destKey: string }>();

    const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

    const selectAll = sql<ProjectRow>`SELECT * FROM projects`.pipe(Effect.orDie);
    const selectById = (id: string) =>
      sql<ProjectRow>`SELECT * FROM projects WHERE id = ${id}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows[0]),
      );
    const selectByKey = (key: string) =>
      sql<ProjectRow>`SELECT * FROM projects WHERE path_key = ${key}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows[0]),
      );

    /**
     * Runs `write`, appends `event(result)` (unless `null`) in the same transaction, then broadcasts it.
     */
    const commit = <A>(write: Effect.Effect<A>, event: (result: A) => ProjectEvent | null, aggregateId: string) =>
      Effect.gen(function* () {
        const result = yield* write;
        const ev = event(result);
        const stored = ev === null ? [] : yield* store.append([{ type: ev.type, aggregateId, payload: ev.payload }]);
        return { result, stored };
      }).pipe(
        sql.withTransaction,
        Effect.orDie,
        Effect.tap(({ stored }) => Effect.forEach(stored, events.publish, { discard: true })),
        Effect.map(({ result }) => result),
      );

    const writeRow = (row: ProjectRow) =>
      sql`
        UPDATE projects SET
          name = ${row.name},
          default_branch = ${row.default_branch},
          remote_url = ${row.remote_url},
          pinned = ${row.pinned},
          pinned_at = ${row.pinned_at},
          collapsed = ${row.collapsed},
          auto_collapsed_activity_at = ${row.auto_collapsed_activity_at},
          permission_mode_default = ${row.permission_mode_default},
          last_activity_at = ${row.last_activity_at}
        WHERE id = ${row.id}
      `.pipe(Effect.orDie, Effect.as(row));

    const saveUpdated = (row: ProjectRow) =>
      commit(writeRow(row), (saved) => ({ type: "project.updated", payload: { project: toProject(saved) } }), row.id);

    const list: ProjectServiceShape["list"] = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const rows = yield* selectAll;
      const result: Array<ProjectRow> = [];
      for (const row of rows) {
        const state = {
          collapsed: row.collapsed === 1,
          lastActivityAt: row.last_activity_at,
          autoCollapsedActivityAt: row.auto_collapsed_activity_at,
        };
        const next = applyAutoCollapse(state, nowMs);
        if (next === state) {
          result.push(row);
          continue;
        }
        result.push(
          yield* saveUpdated({
            ...row,
            collapsed: next.collapsed ? 1 : 0,
            auto_collapsed_activity_at: next.autoCollapsedActivityAt,
          }),
        );
      }
      return result.sort((a, b) => compareProjects(sortable(a), sortable(b))).map(toProject);
    }).pipe(Effect.withSpan("ProjectService.list"));

    const addFolder: ProjectServiceShape["addFolder"] = (input) =>
      Effect.gen(function* () {
        const absolute = absolutePath(input, platform);
        const isFolder = yield* Effect.promise(() =>
          stat(absolute).then(
            (stats) => stats.isDirectory(),
            () => false,
          ),
        );
        if (!isFolder) return yield* Effect.fail(new NotAFolder());
        const path = absolutePath(yield* canonicalPath(absolute), platform);
        const key = pathKey(path, platform);

        const existing = yield* selectByKey(key);
        if (existing) return toProject(existing);

        const git = yield* Effect.promise(() => readGitInfo(path, env));
        const now = yield* nowIso;
        const row: ProjectRow = {
          id: randomUUID(),
          name: folderName(path, platform),
          path,
          path_key: key,
          default_branch: git.defaultBranch ?? null,
          remote_url: git.remoteUrl ?? null,
          pinned: 0,
          pinned_at: null,
          collapsed: 0,
          auto_collapsed_activity_at: null,
          permission_mode_default: settings?.current().defaultPermissionMode ?? "auto",
          last_activity_at: now,
          created_at: now,
        };
        const insert = sql`
          INSERT INTO projects (id, name, path, path_key, default_branch, remote_url, pinned, pinned_at,
            collapsed, auto_collapsed_activity_at, permission_mode_default, last_activity_at, created_at)
          VALUES (${row.id}, ${row.name}, ${row.path}, ${row.path_key}, ${row.default_branch}, ${row.remote_url},
            ${row.pinned}, ${row.pinned_at}, ${row.collapsed}, ${row.auto_collapsed_activity_at},
            ${row.permission_mode_default}, ${row.last_activity_at}, ${row.created_at})
          ON CONFLICT (path_key) DO NOTHING
          RETURNING id
        `.pipe(Effect.orDie);
        // A concurrent add of the same folder may win the race: then nothing is inserted, no event.
        const inserted = yield* commit(
          insert,
          (rows) => (rows.length > 0 ? { type: "project.added", payload: { project: toProject(row) } } : null),
          row.id,
        );
        if (inserted.length > 0) {
          yield* Effect.logInfo("project.added").pipe(Effect.annotateLogs({ projectId: row.id }));
          return toProject(row);
        }
        const winner = yield* selectByKey(key);
        if (!winner) return yield* Effect.die(new Error("project vanished after a concurrent add"));
        return toProject(winner);
      }).pipe(Effect.withSpan("ProjectService.addFolder"));

    const clone: ProjectServiceShape["clone"] = (input) =>
      Effect.gen(function* () {
        const repo = input.repo.trim();
        const target = parseCloneTarget(repo);
        if (target === undefined) return yield* Effect.fail(new GitError({ stderr: `invalid repository: ${repo}` }));
        const parent = absolutePath(input.parentDir ?? (yield* resolveDefaults).cloneDir, platform);
        const dest = join(parent, target.name);

        // The same repo, or another one into the same folder, is being cloned (its `.git` is already there).
        const destKey = pathKey(dest, platform);
        const busy = () => running.has(repo) || [...running.values()].some((entry) => entry.destKey === destKey);
        if (busy()) return yield* Effect.fail(new Busy());
        const existing = yield* Effect.promise(() => inspectDestination(dest));
        if (busy()) return yield* Effect.fail(new Busy());
        // Already cloned there: just add it.
        if (existing === "repository") return yield* addFolder(dest);
        if (existing === "occupied") return yield* Effect.fail(new DestinationExists({ path: dest }));
        const created = existing === "missing";
        // Reserved with no yield since the last check, so a second clone is `Busy`.
        const controller = new AbortController();
        running.set(repo, { controller, destKey });
        let git: Promise<GitResult> | undefined;
        const release = Effect.gen(function* () {
          running.delete(repo);
          if (!controller.signal.aborted || git === undefined) return;
          // Cancelled or interrupted: wait for git to die, then leave nothing behind.
          const pending = git;
          yield* Effect.promise(() => pending.then(() => undefined));
          yield* Effect.promise(() => removeHalfClone(dest, created));
        });

        const progress = (phase: CloneProgress["phase"], percent: number) =>
          events.publishCloneProgress({ repo, phase, percent });
        const { outcome, token } = yield* Effect.gen(function* () {
          // GitHub always goes with the token (private repos, no credential prompts); other hosts never get it.
          const token =
            target.github === undefined
              ? undefined
              : yield* resolveGitHubToken({ ...(options.token ?? {}), env: options.token?.env ?? env });
          const url = target.github === undefined ? (target.url ?? "") : cloneUrl(target.github);
          yield* Effect.tryPromise({
            try: () => mkdir(parent, { recursive: true }),
            catch: () => new NotAFolder(),
          });
          yield* progress("starting", 0);
          yield* Effect.logInfo("project.clone.started").pipe(Effect.annotateLogs({ name: target.name }));

          // Interrupting the RPC (client gone) aborts git as `cancelClone` does.
          const outcome = yield* Effect.promise((interrupted) => {
            const stop = () => controller.abort();
            interrupted.addEventListener("abort", stop, { once: true });
            git = cloneRepository({
              url,
              dest,
              env,
              ...(token === undefined ? {} : { extraEnv: gitHubAuthEnv(token) }),
              signal: controller.signal,
              onProgress: (phase, percent) => {
                Effect.runFork(progress(phase, percent));
              },
            });
            return git.finally(() => interrupted.removeEventListener("abort", stop));
          });
          return { outcome, token };
        }).pipe(Effect.ensuring(release));

        if (controller.signal.aborted) {
          yield* progress("cancelled", 0);
          yield* Effect.logInfo("project.clone.cancelled").pipe(Effect.annotateLogs({ name: target.name }));
          return yield* Effect.fail(new Cancelled());
        }
        if (outcome.code !== 0) {
          yield* Effect.promise(() => removeHalfClone(dest, created));
          yield* progress("failed", 0);
          yield* Effect.logWarning("project.clone.failed").pipe(
            Effect.annotateLogs({ name: target.name, code: outcome.code }),
          );
          const stderr = scrub(outcome.stderr, token).trim();
          if (isNetworkFailure(stderr)) return yield* Effect.fail(new NetworkError());
          return yield* Effect.fail(new GitError({ stderr }));
        }
        yield* progress("done", 100);
        yield* Effect.logInfo("project.clone.finished").pipe(Effect.annotateLogs({ name: target.name }));
        return yield* addFolder(dest);
      }).pipe(Effect.withSpan("ProjectService.clone"));

    const cancelClone: ProjectServiceShape["cancelClone"] = (repo) =>
      Effect.sync(() => {
        const entry = running.get(repo.trim());
        if (entry === undefined) return false;
        entry.controller.abort();
        return true;
      });

    const detect: ProjectServiceShape["detect"] = (input) =>
      Effect.gen(function* () {
        const rows = yield* selectAll;
        const exclude = new Set(rows.map((row) => row.path_key ?? pathKey(row.path, platform)));
        const roots = input.roots ?? (yield* resolveDefaults).detectRoots;
        const found = yield* Effect.promise(() =>
          detectRepositories(roots, {
            exclude,
            platform,
            maxDepth: options.detectDepth ?? DEFAULT_DETECT_DEPTH,
            timeoutMs: options.detectTimeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS,
          }),
        );
        return found;
      }).pipe(Effect.withSpan("ProjectService.detect"));

    const update: ProjectServiceShape["update"] = (input) =>
      Effect.gen(function* () {
        const row = yield* selectById(input.id);
        if (!row) return yield* Effect.fail(new NotFound());
        const now = yield* nowIso;
        let next: ProjectRow = row;
        if (input.pinned !== undefined && input.pinned !== (row.pinned === 1)) {
          next = { ...next, pinned: input.pinned ? 1 : 0, pinned_at: input.pinned ? now : null };
        }
        if (input.collapsed !== undefined) next = { ...next, collapsed: input.collapsed ? 1 : 0 };
        if (input.name !== undefined) {
          const name = input.name.trim();
          next = { ...next, name: name.length > 0 ? name : folderName(row.path, platform) };
        }
        if (input.permissionModeDefault !== undefined) {
          next = { ...next, permission_mode_default: input.permissionModeDefault };
        }
        if (next === row) return toProject(row);
        return toProject(yield* saveUpdated(next));
      }).pipe(Effect.withSpan("ProjectService.update"));

    const remove: ProjectServiceShape["remove"] = (id) =>
      Effect.gen(function* () {
        const row = yield* selectById(id);
        if (!row) return yield* Effect.fail(new NotFound());
        if (options.beforeRemove) yield* options.beforeRemove(toProject(row));
        yield* commit(
          sql`DELETE FROM projects WHERE id = ${id}`.pipe(Effect.orDie),
          () => ({ type: "project.removed", payload: { id } }),
          id,
        );
        yield* Effect.logInfo("project.removed").pipe(Effect.annotateLogs({ projectId: id }));
      }).pipe(Effect.withSpan("ProjectService.remove"));

    const recordActivity: ProjectServiceShape["recordActivity"] = (id, at) =>
      Effect.gen(function* () {
        const row = yield* selectById(id);
        if (!row) return yield* Effect.fail(new NotFound());
        const now = yield* nowIso;
        const when = at ?? now;
        if (when <= row.last_activity_at) return;
        yield* saveUpdated({ ...row, last_activity_at: when });
      });

    return ProjectService.of({
      list,
      addFolder,
      clone,
      cancelClone,
      defaults: resolveDefaults,
      detect,
      update,
      remove,
      recordActivity,
    });
  });

/** `ProjectService` over the database and the event store. Also provides `ProjectEvents`. */
export const layer = (options: ProjectServiceOptions = {}) =>
  Layer.effect(ProjectService, make(options)).pipe(Layer.provideMerge(ProjectEventsLayer));
