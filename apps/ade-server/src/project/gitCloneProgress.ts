/**
 * Parses the progress lines `git clone --progress` writes to stderr (each `\r` redraw is a line).
 * Ported from T3 Code (v0.1.15, apps/server/src/project/gitCloneProgress.ts), without the Git LFS
 * helpers, plus `overallPercent`, which turns the per-stage percent into one 0-100 bar.
 */

export type CloneStage = "counting" | "receiving" | "resolving" | "checkout";

export interface GitCloneProgressLine {
  readonly stage: CloneStage;
  readonly percent: number | null;
}

const STAGE_PREFIXES: ReadonlyArray<readonly [RegExp, CloneStage]> = [
  [/^remote: Enumerating objects/, "counting"],
  [/^remote: Counting objects/, "counting"],
  [/^remote: Compressing objects/, "counting"],
  [/^Receiving objects/, "receiving"],
  [/^Resolving deltas/, "resolving"],
  [/^Updating files/, "checkout"],
  [/^Checking out files/, "checkout"],
  [/^Filtering content/, "checkout"],
];

// Linear on hostile remote output: the tail is checked in code instead of with backtracking groups.
const PERCENT = /:\s+(\d+)%\s+\((\d+)\/(\d+)\)(.*)$/s;
const DONE_SUFFIX = ", done.";

/** One progress line, or `null` when the line is not progress. */
export function parseGitCloneProgressLine(line: string): GitCloneProgressLine | null {
  const trimmed = line.trim();
  const stageEntry = STAGE_PREFIXES.find(([pattern]) => pattern.test(trimmed));
  if (!stageEntry) return null;
  const stage = stageEntry[1];
  const match = PERCENT.exec(trimmed);
  if (!match) return { stage, percent: null };
  let tail = (match[4] ?? "").trimEnd();
  if (tail.endsWith(DONE_SUFFIX)) tail = tail.slice(0, -DONE_SUFFIX.length).trimEnd();
  if (tail.length > 0 && !tail.startsWith(",")) return { stage, percent: null };
  const percent = Number(match[1]);
  return { stage, percent: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null };
}

/** Share of the whole clone each stage covers: `[start, end]` in percent. */
const STAGE_RANGES: Readonly<Record<CloneStage, readonly [number, number]>> = {
  counting: [0, 5],
  receiving: [5, 85],
  resolving: [85, 95],
  checkout: [95, 100],
};

/** Percent of the whole clone (0-100, integer) for a stage at `percent` of itself. */
export function overallPercent(stage: CloneStage, percent: number | null): number {
  const [start, end] = STAGE_RANGES[stage];
  return Math.round(start + ((end - start) * (percent ?? 0)) / 100);
}

/** Splits a stderr stream into lines on `\r` and `\n`, keeping the unfinished tail between chunks. */
export function makeLineSplitter(onLine: (line: string) => void): {
  readonly push: (chunk: string) => void;
  readonly flush: () => void;
} {
  let pending = "";
  return {
    push: (chunk) => {
      const parts = (pending + chunk).split(/\r\n|\r|\n/);
      pending = parts.pop() ?? "";
      for (const part of parts) if (part.length > 0) onLine(part);
    },
    flush: () => {
      if (pending.length > 0) onLine(pending);
      pending = "";
    },
  };
}
