import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { detectRepositories, originUrlFromConfig } from "./detect.ts";
import { pathKey } from "./paths.ts";

let base: string;

/** A fake repository: a `.git` folder with a config, which is all detect reads. */
const fakeRepo = (dir: string, remote?: string) => {
  mkdirSync(join(dir, ".git"), { recursive: true });
  const config = remote === undefined ? "[core]\n\tbare = false\n" : `[core]\n[remote "origin"]\n\turl = ${remote}\n`;
  writeFileSync(join(dir, ".git", "config"), config);
};

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "disruptive-detect-test-"));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
}, 120_000);

test("originUrlFromConfig reads origin only, without credentials", () => {
  const config =
    '[remote "upstream"]\n\turl = https://github.com/u/r.git\n[remote "origin"]\n\turl = https://tok@github.com/o/r.git\n';
  expect(originUrlFromConfig(config)).toBe("https://github.com/o/r.git");
  expect(originUrlFromConfig("[core]\n")).toBeUndefined();
});

describe("detectRepositories", () => {
  test("finds repos up to depth 3, skipping ignored folders, nested repos and added projects", async () => {
    const root = join(base, "rules");
    fakeRepo(join(root, "app"), "https://github.com/petzada/app.git");
    fakeRepo(join(root, "work", "client", "site"));
    fakeRepo(join(root, "app", "packages", "inner")); // inside a repo: not suggested
    fakeRepo(join(root, "a", "b", "c", "too-deep")); // depth 4
    fakeRepo(join(root, "node_modules", "dep"));
    fakeRepo(join(root, "reference", "t3code"));
    fakeRepo(join(root, "added"));
    mkdirSync(join(root, "worktree"), { recursive: true });
    writeFileSync(join(root, "worktree", ".git"), "gitdir: elsewhere\n"); // worktree: a .git file

    const found = await detectRepositories([root, join(base, "missing")], {
      exclude: new Set([pathKey(join(root, "added"))]),
    });
    expect(found).toEqual([
      { path: join(root, "app"), name: "app", remoteUrl: "https://github.com/petzada/app.git" },
      { path: join(root, "work", "client", "site"), name: "site" },
    ]);
  });

  test("scans 3 typical roots in under 5 s", async () => {
    const roots = ["Desktop", "Documents", "dev"].map((name) => join(base, "perf", name));
    let expected = 0;
    for (const root of roots) {
      for (let a = 0; a < 15; a++) {
        for (let b = 0; b < 8; b++) {
          for (let c = 0; c < 4; c++) mkdirSync(join(root, `dir${a}`, `sub${b}`, `leaf${c}`), { recursive: true });
        }
        fakeRepo(join(root, `dir${a}`, "repo"));
        expected++;
        // A big node_modules that must not be walked.
        for (let n = 0; n < 15; n++)
          mkdirSync(join(root, `dir${a}`, "node_modules", `pkg${n}`, "lib"), { recursive: true });
      }
    }

    const started = performance.now();
    const found = await detectRepositories(roots);
    const elapsed = performance.now() - started;
    expect(found).toHaveLength(expected);
    console.info(`detect: ${found.length} repos in ${Math.round(elapsed)} ms`);
    expect(elapsed).toBeLessThan(5000);
  }, 60_000);
  test("skips hidden folders and stops at the time limit", async () => {
    const root = join(base, "hidden");
    fakeRepo(join(root, ".cache", "tool"));
    fakeRepo(join(root, "visible"));
    const found = await detectRepositories([root], { platform: process.platform });
    expect(found.map((repo) => repo.name)).toEqual(["visible"]);
    expect(await detectRepositories([root], { timeoutMs: -1 })).toEqual([]);
  });
});
