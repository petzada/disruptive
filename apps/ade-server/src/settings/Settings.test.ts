import { describe, expect, test } from "bun:test";

import type { Settings } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ClaudeAdapter from "../provider/claude/ClaudeAdapter.ts";
import { ProviderAdapter } from "../provider/ProviderAdapter.ts";
import { DEFAULT_SETTINGS, make, SettingsService, layer as settingsLayer } from "./Settings.ts";

const IS_WINDOWS = process.platform === "win32";
const abs = (name: string) => (IS_WINDOWS ? `C:\\dev\\${name}` : `/dev-test/${name}`);
const DEFAULTS = {
  terminalShell: "pwsh",
  worktreesDir: abs("worktrees"),
  detectRoots: [abs("a")],
  cloneDir: abs("clones"),
};
/** Only `pwsh` and `bash` are "on the PATH" in these tests. */
const which = (command: string) => (command === "pwsh" || command === "bash" ? `/bin/${command}` : null);

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Sqlite.layerMemory)));

describe("Settings", () => {
  test("starts with the defaults; an update is saved, applied at once and read back by a new instance", async () => {
    await run(
      Effect.gen(function* () {
        const first = yield* make({ defaults: DEFAULTS, which });
        expect(yield* first.get).toEqual({ settings: DEFAULT_SETTINGS, defaults: DEFAULTS });
        expect(first.current().claudeAiConnectors).toBe(false);

        const state = yield* first.update({
          claudeAiConnectors: true,
          defaultModel: "sonnet",
          defaultEffort: "high",
          worktreesDir: abs("wt"),
          detectRoots: [abs("x"), abs("x"), abs("y")],
          terminalShell: "bash",
          autoCompactPercent: 70,
          onboardingCompletedAt: "2026-12-12T10:00:00.000Z",
        });
        expect(state.settings).toMatchObject({
          onboardingCompletedAt: "2026-12-12T10:00:00.000Z",
          claudeAiConnectors: true,
          defaultModel: "sonnet",
          defaultEffort: "high",
          worktreesDir: abs("wt"),
          detectRoots: [abs("x"), abs("y")],
          terminalShell: "bash",
          autoCompactPercent: 70,
        });
        expect(first.current()).toEqual(state.settings);

        // Back to the default with null.
        yield* first.update({ worktreesDir: null });
        const second = yield* make({ defaults: DEFAULTS, which });
        expect(second.current()).toEqual({ ...state.settings, worktreesDir: null });
      }),
    );
  });

  test("an invalid value fails with InvalidSetting and nothing of the patch is saved", async () => {
    await run(
      Effect.gen(function* () {
        const settings = yield* make({ defaults: DEFAULTS, which });
        const cases: ReadonlyArray<readonly [keyof Settings, Partial<Record<keyof Settings, unknown>>]> = [
          ["worktreesDir", { worktreesDir: "relative/folder" }],
          ["cloneDir", { cloneDir: " " }],
          ["detectRoots", { detectRoots: [] }],
          ["terminalShell", { terminalShell: "not-a-shell" }],
          ["defaultModel", { defaultModel: "" }],
          ["defaultEffort", { defaultEffort: "huge" }],
          ["autoCompactPercent", { autoCompactPercent: 40 }],
          ["autoCompactPercent", { autoCompactPercent: 85.5 }],
          ["defaultPermissionMode", { defaultPermissionMode: "ask" }],
          ["onboardingCompletedAt", { onboardingCompletedAt: "ontem" }],
          ["onboardingCompletedAt", { onboardingCompletedAt: "2026-13-40T00:00:00.000Z" }],
          ["onboardingCompletedAt", { onboardingCompletedAt: true }],
        ];
        for (const [key, patch] of cases) {
          const error = yield* Effect.flip(
            settings.update({ claudeAiConnectors: true, ...patch } as Parameters<typeof settings.update>[0]),
          );
          expect(error).toMatchObject({ _tag: "InvalidSetting", key });
        }
        expect(settings.current()).toEqual(DEFAULT_SETTINGS);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT key FROM settings`).toEqual([]);
      }),
    );
  });

  test("a stored value that does not validate falls back to the default of that key only", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-12-12T00:00:00.000Z";
        yield* sql`INSERT INTO settings (key, value, updated_at) VALUES ('autoCompactPercent', '7', ${at})`;
        yield* sql`INSERT INTO settings (key, value, updated_at) VALUES ('defaultModel', '"opus"', ${at})`;
        yield* sql`INSERT INTO settings (key, value, updated_at) VALUES ('somethingElse', 'true', ${at})`;
        const settings = yield* make({ defaults: DEFAULTS, which });
        expect(settings.current()).toEqual({ ...DEFAULT_SETTINGS, defaultModel: "opus" });
      }),
    );
  });

  test("uiMode (M3-08): simple by default and in older databases, validated, kept across instances", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // A database from before the key: other settings saved, no uiMode.
        yield* sql`INSERT INTO settings (key, value, updated_at) VALUES ('defaultModel', '"opus"', '2026-12-12T00:00:00.000Z')`;
        const first = yield* make({ defaults: DEFAULTS, which });
        expect(first.current().uiMode).toBe("simple");
        expect((yield* first.get).settings).toMatchObject({ uiMode: "simple", defaultModel: "opus" });

        const error = yield* Effect.flip(
          first.update({ uiMode: "expert" } as unknown as Parameters<typeof first.update>[0]),
        );
        expect(error).toMatchObject({ _tag: "InvalidSetting", key: "uiMode" });
        expect(first.current().uiMode).toBe("simple");

        const state = yield* first.update({ uiMode: "advanced" });
        expect(state.settings.uiMode).toBe("advanced");
        const second = yield* make({ defaults: DEFAULTS, which });
        expect(second.current()).toMatchObject({ uiMode: "advanced", defaultModel: "opus" });

        // A hand-edited value that no longer validates goes back to simple.
        yield* sql`UPDATE settings SET value = '"weird"' WHERE key = 'uiMode'`;
        const third = yield* make({ defaults: DEFAULTS, which });
        expect(third.current().uiMode).toBe("simple");
      }),
    );
  });
});

describe("Claude adapter and Ajustes", () => {
  test("each new session reads the connectors switch and the compaction from the settings", async () => {
    const envs: Array<Record<string, string | undefined>> = [];
    const query: ClaudeAdapter.QueryFunction = (params) => {
      envs.push({ ...(params.options?.env ?? {}) });
      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const fake = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            await done;
            return { done: true as const, value: undefined };
          },
        }),
        close: () => finish(),
        interrupt: async () => finish(),
      };
      return fake as unknown as ReturnType<ClaudeAdapter.QueryFunction>;
    };
    const app = ClaudeAdapter.layer({ query, resolveExecutable: () => undefined, env: { PATH: "/bin" } }).pipe(
      Layer.provideMerge(settingsLayer({ defaults: DEFAULTS, which })),
    );
    await run(
      Effect.gen(function* () {
        const adapter = yield* ProviderAdapter;
        const settings = yield* SettingsService;
        const open = () =>
          adapter.open({ threadId: "t1", cwd: process.cwd(), model: "default", permissionMode: "auto" }).close();

        open();
        expect(envs[0]).toMatchObject({ ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "85" });
        expect(envs[0]?.DISABLE_AUTO_COMPACT).toBeUndefined();

        yield* settings.update({ claudeAiConnectors: true, autoCompact: false });
        open();
        expect(envs[1]?.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined();
        expect(envs[1]).toMatchObject({ DISABLE_AUTO_COMPACT: "1" });
        expect(envs[1]?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
      }).pipe(Effect.provide(app)),
    );
  });

  test("without the settings service, the static option still decides", () => {
    expect(ClaudeAdapter.sessionEnv({ PATH: "/bin", DISABLE_AUTO_COMPACT: "1" }, false)).toEqual({
      PATH: "/bin",
      DISABLE_AUTO_COMPACT: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
    expect(
      ClaudeAdapter.sessionEnv({ PATH: "/bin", DISABLE_AUTO_COMPACT: "1" }, false, {
        autoCompact: true,
        autoCompactPercent: 60,
      }),
    ).toEqual({ PATH: "/bin", ENABLE_CLAUDEAI_MCP_SERVERS: "false", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "60" });
  });
});
