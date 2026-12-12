/**
 * `commands.list` (spec m1/04 §Composer, `/`; docs/contracts/ade-rpc.md §Comandos (1.4.3)).
 *
 * The list is, in order:
 * 1. the disruptive's built-ins (`BUILTIN_COMMANDS`), which the UI runs;
 * 2. the project's and the user's commands and skills found on disk (`scan.ts`);
 * 3. what Claude Code reports for the folder (`ProviderAdapter.commands`): plugins and MCP prompts
 *    (`plugin`) and Claude Code's own commands (`claude`). A name already listed is not repeated, but
 *    its `argumentHint` fills a gap of the file's.
 *
 * Built-in names win: Claude Code's `/review`, `/model`, `/compact`... are hidden by the disruptive's.
 *
 * Claude Code's list of a folder without a live session takes a probe (seconds, see
 * `provider/claude/claudeCommands.ts`). The list waits for it up to `providerWaitMs`; past that it
 * answers with the last list Claude Code gave for any folder, minus that folder's own project commands
 * (the plugins and Claude Code's commands are the same everywhere), and the probe goes on in the
 * background for the next time.
 */
import { BUILTIN_COMMANDS, type CommandSource, NotFound, type SlashCommand } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectService } from "../project/ProjectService.ts";
import { ProviderAdapter, type ProviderCommand } from "../provider/ProviderAdapter.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { oneLine, type ScannedCommand, scanCommands } from "./scan.ts";

/** How long `commands.list` waits for Claude Code's list before answering without it. */
export const DEFAULT_PROVIDER_WAIT_MS = 2_500;

export interface CommandsServiceOptions {
  /** The user's Claude folder. Default: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
  readonly userDir?: string;
  /** Default `DEFAULT_PROVIDER_WAIT_MS`. */
  readonly providerWaitMs?: number;
}

export interface CommandsListInput {
  readonly threadId?: string;
  readonly projectId?: string;
}

export interface CommandsServiceShape {
  readonly list: (input: CommandsListInput) => Effect.Effect<ReadonlyArray<SlashCommand>, NotFound>;
}

export class CommandsService extends Context.Service<CommandsService, CommandsServiceShape>()(
  "disruptive/ade/CommandsService",
) {}

const SOURCE_ORDER: Readonly<Record<CommandSource, number>> = { builtin: 0, project: 1, user: 2, plugin: 3, claude: 4 };

/** Built-ins, then the scanned ones, then the provider's; by source, then by name. */
export function mergeCommands(
  scanned: ReadonlyArray<ScannedCommand>,
  provider: ReadonlyArray<ProviderCommand>,
): SlashCommand[] {
  const byName = new Map<string, SlashCommand>();
  for (const name of BUILTIN_COMMANDS) byName.set(name, { name, description: "", source: "builtin", kind: "command" });
  for (const command of scanned) {
    const key = command.name.toLowerCase();
    if (byName.has(key)) continue;
    byName.set(key, {
      name: command.name,
      description: command.description,
      source: command.source,
      kind: command.kind,
      ...(command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint }),
    });
  }
  for (const command of provider) {
    const name = command.name.trim();
    if (name === "" || /\s/.test(name.replace(/ \(MCP\)$/, ""))) continue;
    const key = name.toLowerCase();
    const existing = byName.get(key);
    if (existing !== undefined) {
      if (existing.source === "builtin") continue;
      byName.set(key, {
        ...existing,
        ...(existing.argumentHint === undefined && command.argumentHint !== undefined
          ? { argumentHint: command.argumentHint }
          : {}),
        ...(existing.description === "" && command.description !== ""
          ? { description: oneLine(command.description) }
          : {}),
      });
      continue;
    }
    byName.set(key, {
      name,
      description: oneLine(command.description),
      source: command.builtin ? "claude" : "plugin",
      kind: command.builtin ? "command" : "skill",
      ...(command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint }),
    });
  }
  return [...byName.values()].sort(
    (a, b) => SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || a.name.localeCompare(b.name),
  );
}

export const make = (options: CommandsServiceOptions = {}) =>
  Effect.gen(function* () {
    const threads = yield* ThreadService;
    const projects = yield* ProjectService;
    const adapter = yield* ProviderAdapter;

    const folderOf = (input: CommandsListInput) =>
      Effect.gen(function* () {
        if (input.threadId !== undefined) {
          const detail = yield* threads.get(input.threadId);
          return detail.thread.workspace.path;
        }
        if (input.projectId !== undefined) {
          const project = (yield* projects.list).find((item) => item.id === input.projectId);
          if (project !== undefined) return project.path;
        }
        return yield* new NotFound();
      });

    const waitMs = options.providerWaitMs ?? DEFAULT_PROVIDER_WAIT_MS;
    /** Claude Code's last list (of any folder), and the project command names of that folder. */
    let last:
      | { readonly commands: ReadonlyArray<ProviderCommand>; readonly projectNames: ReadonlySet<string> }
      | undefined;
    const fallback = (): ReadonlyArray<ProviderCommand> =>
      last === undefined ? [] : last.commands.filter((command) => !last?.projectNames.has(command.name.toLowerCase()));

    const providerCommands = async (input: CommandsListInput, cwd: string, scanned: ReadonlyArray<ScannedCommand>) => {
      if (adapter.commands === undefined) return [];
      const projectNames = new Set(
        scanned.filter((command) => command.source === "project").map((command) => command.name.toLowerCase()),
      );
      const pending = adapter
        .commands({ cwd, ...(input.threadId === undefined ? {} : { threadId: input.threadId }) })
        .then((commands) => {
          if (commands.length > 0) last = { commands, projectNames };
          return commands;
        })
        .catch(() => [] as ReadonlyArray<ProviderCommand>);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), waitMs);
      });
      const first = await Promise.race([pending, late]);
      clearTimeout(timer);
      return first === undefined || first.length === 0 ? fallback() : first;
    };

    const list: CommandsServiceShape["list"] = (input) =>
      Effect.gen(function* () {
        const cwd = yield* folderOf(input);
        return yield* Effect.promise(async () => {
          const scanned = await scanCommands({
            cwd,
            ...(options.userDir === undefined ? {} : { userDir: options.userDir }),
          }).catch(() => [] as ScannedCommand[]);
          return mergeCommands(scanned, await providerCommands(input, cwd, scanned));
        });
      });

    return CommandsService.of({ list });
  });

export const layer = (options: CommandsServiceOptions = {}) => Layer.effect(CommandsService, make(options));
