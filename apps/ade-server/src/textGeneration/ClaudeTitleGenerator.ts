/**
 * `TitleGenerator` over the Claude Agent SDK (ADR 0003 §Texto gerado): `claude-haiku-5-5`, one turn,
 * no tools, no settings files, no MCP, thinking off, with the `~/.claude` login of the installed CLI.
 *
 * Inspired by T3 Code (v0.1.15, apps/server/src/textGeneration/ClaudeTextGeneration.ts), which runs
 * the CLI by hand; here the SDK runs it, as the spike 0.5.3 validated.
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { query } from "@anthropic-ai/claude-agent-sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { claudeChildEnv, resolveClaudeExecutable } from "./claudeExecutable.ts";
import { buildTitlePrompt, TitleGenerationError, TitleGenerator } from "./TitleGenerator.ts";

export const TITLE_MODEL = "claude-haiku-5-5";

export interface ClaudeTitleGeneratorOptions {
  readonly model?: string;
  /** Path of the Claude Code CLI (Ajustes). Default: found on the PC (`resolveClaudeExecutable`). */
  readonly claudePath?: string;
  /** Environment the child's is built from. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Neutral empty folder: no repository `CLAUDE.md` or project memory reaches the prompt. */
const neutralCwd = () => {
  const dir = join(tmpdir(), "disruptive-title");
  mkdirSync(dir, { recursive: true });
  return dir;
};

async function generateWithSdk(
  text: string,
  executable: string,
  options: ClaudeTitleGeneratorOptions,
  signal: AbortSignal,
): Promise<string> {
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const run = query({
      prompt: buildTitlePrompt(text),
      options: {
        model: options.model ?? TITLE_MODEL,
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

export const make = (options: ClaudeTitleGeneratorOptions = {}) =>
  TitleGenerator.of({
    generate: ({ text }) =>
      Effect.gen(function* () {
        const executable = resolveClaudeExecutable(
          options.claudePath === undefined ? {} : { configuredPath: options.claudePath },
        );
        if (executable === undefined) {
          return yield* Effect.fail(
            new TitleGenerationError({ reason: "not-installed", message: "Claude Code not found" }),
          );
        }
        return yield* Effect.tryPromise({
          try: (signal) => generateWithSdk(text, executable, options, signal),
          catch: (cause) =>
            new TitleGenerationError({
              reason: "failed",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
      }).pipe(Effect.withSpan("ClaudeTitleGenerator.generate")),
  });

export const layer = (options: ClaudeTitleGeneratorOptions = {}): Layer.Layer<TitleGenerator> =>
  Layer.succeed(TitleGenerator, make(options));
