/**
 * The `/` list of the composer (spec m1/04 §Composer, `/`): which commands show for what was typed, in
 * which order, and what picking one does to the text.
 *
 * The list is grouped by source, always in the same order (disruptive, project, user, plugins, Claude
 * Code), so it does not jump while typing. Inside a group, the best match comes first: the name starts
 * with the query, then a part of the name does (`front` finds `cloudflare:frontend`), then the name has
 * it, then the description does. The option that starts active is the best match of the whole list.
 */
import type { BuiltinCommand, CommandSource, SlashCommand } from "@disruptive/contracts";

export const SOURCE_ORDER: ReadonlyArray<CommandSource> = ["builtin", "project", "user", "plugin", "claude"];

/** How well a command matches: 0 best; undefined when it does not. */
export function matchRank(command: SlashCommand, query: string): number | undefined {
  const q = query.trim().toLowerCase();
  if (q === "") return 0;
  const name = command.name.toLowerCase();
  if (name.startsWith(q)) return 0;
  if (name.split(/[:._-]/).some((part) => part.startsWith(q))) return 1;
  if (name.includes(q)) return 2;
  if (command.description.toLowerCase().includes(q)) return 3;
  return undefined;
}

export interface FilteredCommands {
  /** In display order: by source, then by match, then by name. */
  readonly items: ReadonlyArray<SlashCommand>;
  /** Index of the best match, -1 when empty. */
  readonly best: number;
}

/**
 * The commands that match `query`. Built-ins show only when `hasBuiltin` says the screen can run them
 * (the "Nova thread" has no diff to review).
 */
export function filterCommands(
  all: ReadonlyArray<SlashCommand>,
  query: string,
  hasBuiltin: (name: BuiltinCommand) => boolean,
): FilteredCommands {
  const ranked: Array<{ readonly command: SlashCommand; readonly rank: number }> = [];
  for (const command of all) {
    if (command.source === "builtin" && !hasBuiltin(command.name as BuiltinCommand)) continue;
    const rank = matchRank(command, query);
    if (rank !== undefined) ranked.push({ command, rank });
  }
  ranked.sort(
    (a, b) =>
      SOURCE_ORDER.indexOf(a.command.source) - SOURCE_ORDER.indexOf(b.command.source) ||
      a.rank - b.rank ||
      a.command.name.localeCompare(b.command.name),
  );
  let best = -1;
  ranked.forEach((entry, index) => {
    const current = ranked[best];
    if (best === -1 || (current !== undefined && entry.rank < current.rank)) best = index;
  });
  return { items: ranked.map((entry) => entry.command), best };
}

export interface CommandGroup {
  readonly source: CommandSource;
  /** The commands of the group with their index in the whole list (the option ids). */
  readonly items: ReadonlyArray<{ readonly command: SlashCommand; readonly index: number }>;
}

/** The filtered list cut into its groups (it is already in group order). */
export function groupCommands(items: ReadonlyArray<SlashCommand>): CommandGroup[] {
  const groups: Array<{ source: CommandSource; items: Array<{ command: SlashCommand; index: number }> }> = [];
  items.forEach((command, index) => {
    const last = groups.at(-1);
    if (last !== undefined && last.source === command.source) last.items.push({ command, index });
    else groups.push({ source: command.source, items: [{ command, index }] });
  });
  return groups;
}

/**
 * Picking a command for Claude Code: the `/query` word at the start becomes `/name ` and the caret goes
 * after it, ready for the arguments. `rest` is the text without the `/query` word.
 */
export function insertCommand(rest: string, name: string): { readonly text: string; readonly caret: number } {
  const head = `/${name} `;
  return { text: head + rest.replace(/^ +/, ""), caret: head.length };
}
