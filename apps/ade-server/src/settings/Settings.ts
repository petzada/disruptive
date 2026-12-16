/**
 * The Ajustes the ade-server applies (issue 1.8.2, spec m1/08 §Ajustes, docs/contracts/ade-rpc.md
 * §Ajustes): one row per key in the `settings` table (migration 0001), JSON value.
 *
 * Read once when the layer is built and kept in memory: `current()` is synchronous, so the services
 * read it at the moment they act (a new thread, a new terminal, a new agent session...), and a
 * change takes effect from the next one, without restarting anything. Services that run without this
 * layer (most tests) use their own options.
 *
 * A stored value that no longer validates (hand-edited database, older format) falls back to the
 * default of that key; the others stay.
 */
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

import {
  InvalidSetting,
  type Settings,
  type SettingsDefaults,
  type SettingsPatch,
  type SettingsState,
} from "@disruptive/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

export const DEFAULT_SETTINGS: Settings = {
  terminalShell: null,
  worktreesDir: null,
  detectRoots: null,
  cloneDir: null,
  defaultModel: "default",
  defaultEffort: null,
  defaultPermissionMode: "auto",
  autoCompact: true,
  autoCompactPercent: 85,
  claudeAiConnectors: false,
  onboardingCompletedAt: null,
  uiMode: "simple",
};

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as ReadonlyArray<keyof Settings>;

/** Bounds of `autoCompactPercent`. */
export const AUTO_COMPACT_MIN = 50;
export const AUTO_COMPACT_MAX = 95;
/** At most this many folders to scan. */
export const MAX_DETECT_ROOTS = 20;
const MAX_PATH = 1024;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;
/** `YYYY-MM-DDTHH:MM:SS(.sss)Z`, as `Date.prototype.toISOString` writes it. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const EFFORTS: ReadonlySet<unknown> = new Set(["low", "medium", "high", "xhigh", "max"]);

export interface SettingsShape {
  /** The settings in force now. Synchronous: read it when acting, never cache it. */
  readonly current: () => Settings;
  /** What each `null` stands for on this PC. */
  readonly defaults: SettingsDefaults;
  readonly get: Effect.Effect<SettingsState>;
  /** Validates the whole patch, saves it in one transaction and applies it. Nothing is saved on error. */
  readonly update: (patch: SettingsPatch) => Effect.Effect<SettingsState, InvalidSetting>;
}

export class SettingsService extends Context.Service<SettingsService, SettingsShape>()("disruptive/ade/Settings") {}

export interface SettingsOptions {
  /** What `null` means for each path setting. `server.ts` passes the real ones. */
  readonly defaults: SettingsDefaults;
  /** Finds a command on the PATH (shell validation). Default `Bun.which`. */
  readonly which?: (command: string) => string | null;
}

type Which = (command: string) => string | null;

const isPath = (value: unknown): value is string =>
  typeof value === "string" && value.trim() === value && value !== "" && value.length <= MAX_PATH && isAbsolute(value);

/** Whether `value` is acceptable for `key`. Paths must be absolute; the shell must exist. */
export function isValidSetting(key: keyof Settings, value: unknown, which: Which): boolean {
  switch (key) {
    case "worktreesDir":
    case "cloneDir":
      return value === null || isPath(value);
    case "detectRoots":
      return (
        value === null ||
        (Array.isArray(value) && value.length > 0 && value.length <= MAX_DETECT_ROOTS && value.every(isPath))
      );
    case "terminalShell":
      if (value === null) return true;
      if (typeof value !== "string" || value.trim() !== value || value === "" || value.length > MAX_PATH) return false;
      return isAbsolute(value) ? existsSync(value) : which(value) !== null;
    case "defaultModel":
      return typeof value === "string" && MODEL_PATTERN.test(value);
    case "defaultEffort":
      return value === null || EFFORTS.has(value);
    case "defaultPermissionMode":
      return value === "auto" || value === "bypass";
    case "autoCompact":
    case "claudeAiConnectors":
      return typeof value === "boolean";
    case "onboardingCompletedAt":
      return (
        value === null || (typeof value === "string" && ISO_INSTANT.test(value) && !Number.isNaN(Date.parse(value)))
      );
    case "uiMode":
      return value === "simple" || value === "advanced";
    case "autoCompactPercent":
      return (
        typeof value === "number" && Number.isInteger(value) && value >= AUTO_COMPACT_MIN && value <= AUTO_COMPACT_MAX
      );
  }
}

/** Same folders once (case-insensitive on Windows), in order. */
const uniquePaths = (paths: ReadonlyArray<string>): ReadonlyArray<string> => {
  const seen = new Set<string>();
  return paths.filter((path) => {
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const make = (options: SettingsOptions) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const which: Which = options.which ?? ((command) => Bun.which(command));
    const lock = yield* Semaphore.make(1);

    // Rows from the database over the defaults, key by key. Shell existence is not checked here (a
    // shell removed later still shows up in Ajustes, and the terminal says why it cannot start).
    const rows = yield* sql<{ readonly key: string; readonly value: string }>`SELECT key, value FROM settings`.pipe(
      Effect.orDie,
    );
    let state: Settings = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      const key = SETTING_KEYS.find((known) => known === row.key);
      if (key === undefined) continue;
      let value: unknown;
      try {
        value = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (isValidSetting(key, value, () => "")) state = { ...state, [key]: value };
    }

    const snapshot = (): SettingsState => ({ settings: state, defaults: options.defaults });

    const update = (patch: SettingsPatch) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const changes: Array<readonly [keyof Settings, unknown]> = [];
          for (const key of SETTING_KEYS) {
            if (!Object.hasOwn(patch, key)) continue;
            let value: unknown = patch[key];
            if (!isValidSetting(key, value, which)) return yield* Effect.fail(new InvalidSetting({ key }));
            if (key === "detectRoots" && Array.isArray(value)) value = uniquePaths(value);
            changes.push([key, value]);
          }
          if (changes.length === 0) return snapshot();
          const at = new Date(yield* Clock.currentTimeMillis).toISOString();
          yield* Effect.forEach(
            changes,
            ([key, value]) => sql`
            INSERT INTO settings (key, value, updated_at) VALUES (${key}, ${JSON.stringify(value)}, ${at})
            ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          `,
            { discard: true },
          ).pipe(sql.withTransaction, Effect.orDie);
          let next = state;
          for (const [key, value] of changes) next = { ...next, [key]: value };
          state = next;
          yield* Effect.logInfo("settings.updated").pipe(Effect.annotateLogs({ keys: changes.map(([key]) => key) }));
          return snapshot();
        }),
      );

    return SettingsService.of({
      current: () => state,
      defaults: options.defaults,
      get: Effect.sync(snapshot),
      update,
    });
  });

export const layer = (options: SettingsOptions): Layer.Layer<SettingsService, never, SqlClient.SqlClient> =>
  Layer.effect(SettingsService, make(options));

/** The settings service when the app provides one (`server.ts`); `undefined` in services built alone. */
export const optional: Effect.Effect<SettingsShape | undefined> = Effect.map(
  Effect.serviceOption(SettingsService),
  Option.getOrUndefined,
);
