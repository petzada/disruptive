/**
 * The commands and skills on disk, the way Claude Code finds them (spec m1/04 §Composer, `/`):
 * - commands: `.claude/commands/**\/*.md`, named after the file (`review-pr.md` → `/review-pr`);
 * - skills: `.claude/skills/<name>/SKILL.md`, named after the folder (or `name:` of the frontmatter);
 * - user: under `~/.claude` (or `CLAUDE_CONFIG_DIR`); project: under the folder and its parents, up to
 *   the repository root.
 *
 * Only the frontmatter is read (`description`, `argument-hint`, `name`, `user-invocable`); a command
 * without `description` takes the first line of its text. A skill with `user-invocable: false` is left
 * out (only the model calls it). Everything here is the user's text: it is returned as plain strings and
 * never interpreted. Plain promises over `node:fs`; small caps keep a huge folder from slowing the list.
 *
 * Shape inspired by T3 Code (v0.1.15, apps/server/src/provider/Drivers/ClaudeSkills.ts), much reduced:
 * plugins, managed settings and skill overrides come from Claude Code itself (`supportedCommands`).
 */
import { existsSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type ScanSource = "project" | "user";

export interface ScannedCommand {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  readonly kind: "command" | "skill";
  readonly source: ScanSource;
}

/** Bytes read from the top of each file: the frontmatter and the first line live there. */
export const HEAD_BYTES = 16 * 1024;
/** Files looked at per root. */
export const MAX_FILES_PER_ROOT = 400;
/** Folder depth under `commands/`. */
const MAX_DEPTH = 4;
/** Longest description kept (one line). */
export const MAX_DESCRIPTION = 240;

export interface Frontmatter {
  readonly fields: Readonly<Record<string, string>>;
  /** The text after the frontmatter (or the whole text without one). */
  readonly body: string;
}

const unquote = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if ((first === '"' || first === "'") && trimmed.endsWith(first)) {
      const inner = trimmed.slice(1, -1);
      return first === '"' ? inner.replace(/\\"/g, '"').replace(/\\n/g, " ") : inner.replace(/''/g, "'");
    }
  }
  return trimmed;
};

/**
 * The `---` frontmatter of a Markdown file, as flat `key: value` pairs. Enough YAML for what commands
 * and skills use: plain, quoted and block (`|`, `>`) scalars. Lists and maps are skipped.
 */
export function parseFrontmatter(text: string): Frontmatter {
  const source = text.startsWith("﻿") ? text.slice(1) : text;
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (match === null) return { fields: {}, body: source };
  const fields: Record<string, string> = {};
  const lines = (match[1] ?? "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const pair = /^([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (pair === null) continue;
    const key = (pair[1] ?? "").toLowerCase();
    const raw = (pair[2] ?? "").trim();
    if (/^[|>][+-]?$/.test(raw)) {
      // Block scalar: the indented lines that follow.
      const block: string[] = [];
      while (index + 1 < lines.length && /^(\s+\S|\s*$)/.test(lines[index + 1] ?? "")) {
        block.push((lines[index + 1] ?? "").trim());
        index++;
      }
      fields[key] = block.filter((part) => part !== "").join(" ");
    } else {
      fields[key] = unquote(raw.replace(/\s+#.*$/, ""));
    }
  }
  return { fields, body: source.slice(match[0].length) };
}

/** One line, without Markdown heading marks, cut at `MAX_DESCRIPTION`. */
export function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_DESCRIPTION ? `${line.slice(0, MAX_DESCRIPTION - 1).trimEnd()}…` : line;
}

/** First line of text of a body, skipping blank lines and headings' `#`. */
export function firstLine(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const text = line.replace(/^#+\s*/, "").trim();
    if (text !== "") return text;
  }
  return "";
}

const falsy = (value: string | undefined): boolean =>
  value !== undefined && ["false", "no", "off", "0"].includes(value.trim().toLowerCase());

/** Names Claude Code accepts as `/name`. */
const VALID_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

async function readHead(path: string): Promise<string | undefined> {
  try {
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function listDir(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** `<root>/commands/**\/*.md`. */
async function scanCommandFiles(root: string, source: ScanSource): Promise<ScannedCommand[]> {
  const found: ScannedCommand[] = [];
  let budget = MAX_FILES_PER_ROOT;
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = (await listDir(dir)).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (budget <= 0) return;
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) await walk(path, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      budget--;
      const name = entry.name.slice(0, -3);
      if (!VALID_NAME.test(name)) continue;
      const text = await readHead(path);
      if (text === undefined) continue;
      const { fields, body } = parseFrontmatter(text);
      const hint = oneLine(fields["argument-hint"] ?? "");
      found.push({
        name,
        description: oneLine(fields.description ?? firstLine(body)),
        ...(hint === "" ? {} : { argumentHint: hint }),
        kind: "command",
        source,
      });
    }
  };
  await walk(join(root, "commands"), 0);
  return found;
}

/** `<root>/skills/<name>/SKILL.md`. */
async function scanSkills(root: string, source: ScanSource): Promise<ScannedCommand[]> {
  const found: ScannedCommand[] = [];
  const entries = (await listDir(join(root, "skills"))).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries.slice(0, MAX_FILES_PER_ROOT)) {
    if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
    const text = await readHead(join(root, "skills", entry.name, "SKILL.md"));
    if (text === undefined) continue;
    const { fields, body } = parseFrontmatter(text);
    if (falsy(fields["user-invocable"])) continue;
    const name = entry.name;
    if (!VALID_NAME.test(name)) continue;
    const hint = oneLine(fields["argument-hint"] ?? "");
    found.push({
      name,
      description: oneLine(fields.description ?? firstLine(body)),
      ...(hint === "" ? {} : { argumentHint: hint }),
      kind: "skill",
      source,
    });
  }
  return found;
}

/** The user's Claude folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function userClaudeDir(env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()) {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return configured !== undefined && configured !== "" ? resolve(configured) : join(home, ".claude");
}

/** The folder and its parents up to the repository root (the first with `.git`); just the folder without one. */
export function projectRoots(cwd: string): string[] {
  const roots: string[] = [];
  let dir = resolve(cwd);
  for (;;) {
    roots.push(dir);
    if (existsSync(join(dir, ".git"))) return roots;
    const parent = dirname(dir);
    if (parent === dir) return [resolve(cwd)];
    dir = parent;
  }
}

const sameDir = (a: string, b: string) =>
  process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

export interface ScanOptions {
  readonly cwd: string;
  /** The user's Claude folder. Default `userClaudeDir()`. */
  readonly userDir?: string;
}

/**
 * The commands and skills of the folder (project) and of the user. A name found twice keeps the first:
 * the nearest project folder, then the user's; a skill wins over a command of the same name.
 */
export async function scanCommands(options: ScanOptions): Promise<ScannedCommand[]> {
  const userDir = options.userDir ?? userClaudeDir();
  const roots: Array<{ readonly dir: string; readonly source: ScanSource }> = [];
  for (const dir of projectRoots(options.cwd)) {
    const claudeDir = join(dir, ".claude");
    // The home folder's `.claude` is the user's, not a project's.
    if (sameDir(claudeDir, userDir)) continue;
    roots.push({ dir: claudeDir, source: "project" });
  }
  roots.push({ dir: userDir, source: "user" });
  const found: ScannedCommand[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const batch = [...(await scanSkills(root.dir, root.source)), ...(await scanCommandFiles(root.dir, root.source))];
    for (const command of batch) {
      const key = command.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(command);
    }
  }
  return found;
}
