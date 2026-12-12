import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DailyLogFile, formatLogDate, pruneLogs, retentionCutoff, scrubSecrets } from "./logging.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "disruptive-ade-logs-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Local date at noon, away from DST edges. */
const day = (year: number, month: number, date: number) => new Date(year, month - 1, date, 12, 0, 0);

const touch = (name: string) => writeFileSync(join(dir, name), "{}\n");

describe("log dates", () => {
  test("formats the local date as AAAA-MM-DD", () => {
    expect(formatLogDate(day(2026, 3, 7))).toBe("2026-03-07");
  });

  test("keeps 14 days, today included", () => {
    expect(retentionCutoff(day(2026, 12, 12))).toBe("2026-11-29");
    expect(retentionCutoff(day(2026, 3, 5))).toBe("2026-02-20");
  });
});

describe("pruneLogs", () => {
  test("deletes only ade logs older than 14 days", () => {
    for (let offset = 0; offset < 20; offset++) touch(`ade-${formatLogDate(day(2026, 12, 12 - offset))}.log`);
    touch("other.log");
    touch("ade-notadate.log");

    const deleted = pruneLogs(dir, day(2026, 12, 12));

    expect(deleted).toEqual([
      "ade-2026-11-23.log",
      "ade-2026-11-24.log",
      "ade-2026-11-25.log",
      "ade-2026-11-26.log",
      "ade-2026-11-27.log",
      "ade-2026-11-28.log",
    ]);
    const left = readdirSync(dir).filter((name) => /^ade-\d/.test(name));
    expect(left).toHaveLength(14);
    expect(readdirSync(dir)).toContain("other.log");
    expect(readdirSync(dir)).toContain("ade-notadate.log");
  });

  test("a missing directory is not an error", () => {
    expect(pruneLogs(join(dir, "missing"), day(2026, 12, 12))).toEqual([]);
  });
});

describe("DailyLogFile", () => {
  test("prunes on open, writes one file per day and rotates at the day change", () => {
    touch("ade-2026-01-01.log");
    touch("ade-2026-11-30.log");
    let now = day(2026, 12, 12);
    const file = new DailyLogFile({ dir, now: () => now });

    expect(readdirSync(dir)).not.toContain("ade-2026-01-01.log");
    expect(readdirSync(dir)).toContain("ade-2026-11-30.log");

    file.write('{"n":1}');
    now = new Date(2026, 11, 12, 23, 59, 59);
    file.write('{"n":2}');
    // Day change: new file, and the 2026-11-30 file falls out of the window.
    now = new Date(2026, 11, 14, 0, 0, 1);
    file.write('{"n":3}');
    file.close();

    expect(readFileSync(join(dir, "ade-2026-12-12.log"), "utf8")).toBe('{"n":1}\n{"n":2}\n');
    expect(readFileSync(join(dir, "ade-2026-12-14.log"), "utf8")).toBe('{"n":3}\n');
    expect(readdirSync(dir)).not.toContain("ade-2026-11-30.log");
  });
});

describe("scrubSecrets", () => {
  test("replaces every occurrence of a secret", () => {
    expect(scrubSecrets('{"url":"/ws?token=abc","x":"abc"}', ["abc"])).toBe(
      '{"url":"/ws?token=[redacted]","x":"[redacted]"}',
    );
    expect(scrubSecrets("nothing here", ["abc", ""])).toBe("nothing here");
  });
});
