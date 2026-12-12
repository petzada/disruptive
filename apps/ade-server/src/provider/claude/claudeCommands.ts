/**
 * Slash commands and skills of Claude Code (`commands.list`, spec m1/04 §Composer, `/`).
 *
 * The SDK reports them per session (`Query.supportedCommands()`): Claude Code's own, the user's, the
 * project's, the plugins' and the MCP servers' prompts. A thread with a live session asks it; otherwise
 * a probe starts Claude Code in the folder without sending any message (no model call, no tokens),
 * reads the list after the `initialize` handshake and closes it. Probes are cached per folder for a few
 * minutes and shared while one runs.
 */
import type { Options, Query, SDKUserMessage, SlashCommand } from "@anthropic-ai/claude-agent-sdk";

import { AsyncQueue } from "../AsyncQueue.ts";
import type { ProviderCommand } from "../ProviderAdapter.ts";

/** How long a probe may take before it gives up (the CLI starts, loads plugins and MCP servers). */
export const PROBE_TIMEOUT_MS = 20_000;
/** How long a probe's answer is reused for the same folder. */
export const PROBE_TTL_MS = 5 * 60_000;
/** How long a live session has to answer. */
export const LIVE_TIMEOUT_MS = 5_000;

/** The SDK's command, normalized. */
export function toProviderCommand(command: SlashCommand): ProviderCommand {
  const hint = command.argumentHint?.trim() ?? "";
  return {
    name: command.name,
    description: command.description ?? "",
    ...(hint === "" ? {} : { argumentHint: hint }),
    builtin: command.builtin === true,
  };
}

/** Rejects after `ms` (the timer does not keep the process alive). */
export function withTimeout<A>(promise: Promise<A>, ms: number): Promise<A> {
  return new Promise<A>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export type ProbeQuery = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;

/**
 * Starts Claude Code in `options.cwd` with an input that never sends a message, asks for its commands
 * and closes it. Throws when it cannot start or does not answer in time.
 */
export async function probeCommands(
  query: ProbeQuery,
  options: Options,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ReadonlyArray<ProviderCommand>> {
  const input = new AsyncQueue<SDKUserMessage>();
  const abortController = new AbortController();
  const run = query({ prompt: input, options: { ...options, abortController } });
  // The messages are not needed; draining them keeps the SDK's reader going and swallows the end.
  void (async () => {
    try {
      for await (const _ of run) {
        // nothing
      }
    } catch {
      // closed on purpose
    }
  })();
  try {
    const commands = await withTimeout(run.supportedCommands(), timeoutMs);
    return commands.map(toProviderCommand);
  } finally {
    input.close();
    try {
      run.close();
    } catch {
      abortController.abort();
    }
  }
}

/** Probes cached per folder (case-insensitive on Windows), one at a time per folder. */
export function createProbeCache(
  probe: (cwd: string) => Promise<ReadonlyArray<ProviderCommand>>,
  ttlMs = PROBE_TTL_MS,
  now: () => number = Date.now,
) {
  const cache = new Map<string, { readonly at: number; readonly commands: ReadonlyArray<ProviderCommand> }>();
  const running = new Map<string, Promise<ReadonlyArray<ProviderCommand>>>();
  const keyOf = (cwd: string) => (process.platform === "win32" ? cwd.toLowerCase() : cwd);
  return {
    get: (cwd: string): Promise<ReadonlyArray<ProviderCommand>> => {
      const key = keyOf(cwd);
      const hit = cache.get(key);
      if (hit !== undefined && now() - hit.at < ttlMs) return Promise.resolve(hit.commands);
      const pending = running.get(key);
      if (pending !== undefined) return pending;
      const next = probe(cwd).then(
        (commands) => {
          cache.set(key, { at: now(), commands });
          return commands;
        },
        // A failed probe is not cached: the next list tries again.
        () => [] as ReadonlyArray<ProviderCommand>,
      );
      running.set(key, next);
      void next.finally(() => running.delete(key));
      return next;
    },
    /** What a live session reported, so the next list of that folder is fresh without a probe. */
    put: (cwd: string, commands: ReadonlyArray<ProviderCommand>) => {
      cache.set(keyOf(cwd), { at: now(), commands });
    },
  };
}
