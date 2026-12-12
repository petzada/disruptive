/**
 * `ShipTextGenerator` over the Claude Agent SDK, like `ClaudeTitleGenerator`: `claude-haiku-5-5`, one
 * turn, no tools, no settings files, no MCP (so no claude.ai connectors), thinking off, in a neutral
 * empty folder (no repository `CLAUDE.md` reaches the prompt). The reply is a JSON object.
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { query } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { claudeChildEnv, resolveClaudeExecutable } from "./claudeExecutable.ts";
import {
  buildCommitMessagePrompt,
  buildPullRequestPrompt,
  parseJsonObject,
  ShipTextGenerationError,
  ShipTextGenerator,
} from "./ShipTextGenerator.ts";

export const SHIP_TEXT_MODEL = "claude-haiku-5-5";

export interface ClaudeShipTextGeneratorOptions {
  readonly model?: string;
  /** Path of the Claude Code CLI (Ajustes). Default: found on the PC (`resolveClaudeExecutable`). */
  readonly claudePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const neutralCwd = () => {
  const dir = join(tmpdir(), "disruptive-ship-text");
  mkdirSync(dir, { recursive: true });
  return dir;
};

async function runOnce(
  prompt: string,
  executable: string,
  options: ClaudeShipTextGeneratorOptions,
  signal: AbortSignal,
): Promise<string> {
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const run = query({
      prompt,
      options: {
        model: options.model ?? SHIP_TEXT_MODEL,
        pathToClaudeCodeExecutable: executable,
        env: claudeChildEnv(options.env ?? process.env),
        cwd: neutralCwd(),
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        thinking: { type: "disabled" },
        effort: "low",
        maxTurns: 1,
        persistSession: false,
        abortController,
      },
    });
    for await (const message of run) {
      if (message.type !== "result") continue;
      if (message.subtype === "success" && !message.is_error) return message.result;
      throw new Error(`claude result: ${message.subtype}`);
    }
    throw new Error("claude: no result");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Runs `prompt` and reads the string fields `keys` of the JSON reply. */
const generateJson = <K extends string>(
  options: ClaudeShipTextGeneratorOptions,
  prompt: string,
  keys: ReadonlyArray<K>,
  span: string,
) =>
  Effect.gen(function* () {
    const executable = resolveClaudeExecutable(
      options.claudePath === undefined ? {} : { configuredPath: options.claudePath },
    );
    if (executable === undefined) {
      return yield* Effect.fail(
        new ShipTextGenerationError({ reason: "not-installed", message: "Claude Code not found" }),
      );
    }
    const text = yield* Effect.tryPromise({
      try: (signal) => runOnce(prompt, executable, options, signal),
      catch: (cause) =>
        new ShipTextGenerationError({
          reason: "failed",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const json = parseJsonObject(text);
    const result = {} as Record<K, string>;
    for (const key of keys) {
      const value = json?.[key];
      if (typeof value !== "string") {
        return yield* Effect.fail(new ShipTextGenerationError({ reason: "failed", message: `invalid reply: ${key}` }));
      }
      result[key] = value;
    }
    return result;
  }).pipe(Effect.withSpan(span));

export const make = (options: ClaudeShipTextGeneratorOptions = {}) =>
  ShipTextGenerator.of({
    commitMessage: (input) =>
      generateJson(
        options,
        buildCommitMessagePrompt(input),
        ["subject", "body"],
        "ClaudeShipTextGenerator.commitMessage",
      ),
    pullRequest: (input) =>
      generateJson(options, buildPullRequestPrompt(input), ["title", "body"], "ClaudeShipTextGenerator.pullRequest"),
  });

export const layer = (options: ClaudeShipTextGeneratorOptions = {}): Layer.Layer<ShipTextGenerator> =>
  Layer.succeed(ShipTextGenerator, make(options));
