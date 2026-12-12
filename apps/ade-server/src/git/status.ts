/**
 * Parser of `git status --porcelain=v2 --branch -z --untracked-files=all` (the stable machine
 * format): branch, upstream, ahead/behind and the changed files.
 */
import type { GitFileStatus } from "@disruptive/contracts";

export interface ParsedStatus {
  /** Checked-out branch, or `HEAD` when detached. */
  readonly branch: string;
  readonly upstream: string | null;
  readonly ahead: number;
  readonly behind: number;
  readonly files: ReadonlyArray<GitFileStatus>;
}

const stateOf = (xy: string): GitFileStatus["status"] => {
  if (xy.includes("R") || xy.includes("C")) return "renamed";
  if (xy.includes("A")) return "added";
  if (xy.includes("D")) return "deleted";
  return "modified";
};

/** Field `n` (from 0) of a space-separated record, and the rest of the line after it (the path). */
const pathAfter = (record: string, fields: number): string => {
  let index = 0;
  for (let n = 0; n < fields; n++) {
    index = record.indexOf(" ", index) + 1;
    if (index === 0) return "";
  }
  return record.slice(index);
};

export function parsePorcelainV2(output: string): ParsedStatus {
  let branch = "HEAD";
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: Array<GitFileStatus> = [];
  const records = output.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i] ?? "";
    if (record === "") continue;
    if (record.startsWith("# branch.head ")) {
      const head = record.slice("# branch.head ".length);
      branch = head === "(detached)" ? "HEAD" : head;
    } else if (record.startsWith("# branch.upstream ")) {
      upstream = record.slice("# branch.upstream ".length);
    } else if (record.startsWith("# branch.ab ")) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(record);
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
    } else if (record.startsWith("1 ")) {
      files.push({ path: pathAfter(record, 8), status: stateOf(record.slice(2, 4)) });
    } else if (record.startsWith("2 ")) {
      // The original path is the next NUL-separated record.
      const from = records[++i] ?? "";
      files.push({ path: pathAfter(record, 9), status: "renamed", ...(from === "" ? {} : { from }) });
    } else if (record.startsWith("u ")) {
      files.push({ path: pathAfter(record, 10), status: "conflicted" });
    } else if (record.startsWith("? ")) {
      files.push({ path: record.slice(2), status: "untracked" });
    }
  }
  return { branch, upstream, ahead, behind, files };
}
