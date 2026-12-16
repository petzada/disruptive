import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { runGit } from "../git/runGit.ts";
import { makeGitHubClient } from "../github/client.ts";
import { type FakeAnswer, fakeFetch, runCapturingLogs } from "../github/testing.ts";
import { Orchestrator } from "../orchestration/Orchestrator.ts";
import { layerServices } from "../persistence/index.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { layerMemory } from "../persistence/Sqlite.ts";
import * as Projects from "../project/ProjectService.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as Threads from "../thread/ThreadService.ts";
import { layer, PrWatcher } from "./PrWatcher.ts";

const secret = "ghp_simulated_token_never_export";
const repo = "acme/app",
  url = "https://github.com/acme/app/pull/7";
const base = "https://api.github.com/repos/acme/app",
  pull = `${base}/pulls/7`;
const sha = "a".repeat(40);
const ok = (body: unknown) => ({ status: 200, body });
const detail = {
  number: 7,
  html_url: url,
  state: "open",
  head: { ref: "feature", sha },
  base: { ref: "main" },
  title: "A PR",
  body: secret,
};
const input = { repo, prNumber: 7 };
const merge = { threadId: "t", method: "squash" as const, expectedHeadSha: sha };
const runs = `${base}/commits/${sha}/check-runs?per_page=100`;
const endpoint = `${pull}/merge`;
const remote = "https://github.com/Acme/App.git";

function fixture(extra: Record<string, FakeAnswer | readonly FakeAnswer[]> = {}, dir = ".", origin = remote) {
  const fake = fakeFetch({
    [pull]: ok(detail),
    [runs]: ok({ check_runs: [] }),
    [`${base}/commits/${sha}/status?per_page=100`]: ok({ statuses: [] }),
    ...extra,
  });
  const merged: string[] = [];
  const fetches: string[][] = [];
  const services = layer({
    client: makeGitHubClient({ fetch: fake.fetch }),
    token: { env: { GH_TOKEN: "lower-priority" }, vaultToken: async () => secret },
    autoStart: false,
    onPrMerged: async (id) => {
      merged.push(id);
    },
    reviewGit: async (args, options) => {
      if (args.includes("fetch")) {
        fetches.push([...args]);
        // Substitute a local repository for GitHub. No network or credential helper.
        return runGit(
          args.map((arg) => (arg === "origin" ? "." : arg)),
          options,
        );
      }
      return runGit(args, options);
    },
  }).pipe(
    Layer.provide(Layer.succeed(Orchestrator, {} as Orchestrator["Service"])),
    Layer.provideMerge(
      Threads.layer({ worktreesDir: join(dir, "trees") }).pipe(
        Layer.provide(Layer.succeed(TitleGenerator, { generate: () => Effect.die("unexpected title generation") })),
      ),
    ),
    Layer.provideMerge(Projects.layer()),
    Layer.provideMerge(layerServices),
    Layer.provideMerge(layerMemory),
  );
  const setup = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = new Date().toISOString();
    yield* sql`INSERT INTO projects (id,name,path,path_key,remote_url,last_activity_at,created_at) VALUES ('p','app',${dir},${dir},${origin},${at},${at})`;
    const pr = JSON.stringify({ number: 7, url, state: "open", checks: "none" });
    yield* sql`INSERT INTO threads (id,project_id,title,slug,workspace,model,pr,created_at,updated_at) VALUES ('t','p','Local','local',${JSON.stringify({ kind: "folder", path: dir })},'default',${pr},${at},${at})`;
    const watcher = yield* PrWatcher;
    return { watcher, review: watcher.review, sql, threads: yield* Threads.ThreadService };
  });
  const run = <A, E>(f: (ctx: Effect.Success<typeof setup>) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.runPromise(setup.pipe(Effect.flatMap(f), Effect.provide(services)));
  return { run, calls: fake.calls, merged, fetches };
}

for (const origin of [remote, "git@github.com:acme/App.git", "ssh://git@github.com/acme/app.git"]) {
  test(`opens and reuses one verified worktree for ${origin}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ade-review-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
        }).trim();
      git("init", "-q", "-b", "main");
      git("remote", "add", "origin", origin);
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-q", "--allow-empty", "-m", "test");
      const head = git("rev-parse", "HEAD");
      git("update-ref", "refs/pull/7/head", head);
      writeFileSync(join(dir, ".git/hooks/post-checkout"), "#!/bin/sh\ntouch unexpected\n", { mode: 0o755 });
      const h = fixture({ [pull]: ok({ ...detail, head: { ref: "feature", sha: head } }) }, dir, origin);
      await h.run(({ review, sql }) =>
        Effect.gen(function* () {
          const open = review.openForReview({ ...input, repo: "ACME/App", botId: "b" });
          const [a, b] = yield* Effect.all([open, open], { concurrency: 2 });
          expect(a.thread.id).toBe(b.thread.id);
          expect(a.thread.workspace).toMatchObject({ kind: "worktree", branch: "dsr/pr-7" });
          expect(git("-C", a.thread.workspace.path, "rev-parse", "HEAD")).toBe(head);
          expect(existsSync(join(a.thread.workspace.path, "unexpected"))).toBe(false);
          expect(h.fetches).toHaveLength(1);
          expect(h.fetches[0]).toContain("refs/pull/7/head");
          expect(yield* runMigrations).toEqual([]);
          const rows =
            yield* sql`SELECT review_pr_repo,review_pr_number,review_bot_id FROM threads WHERE id=${a.thread.id}`;
          expect(rows[0]).toEqual({ review_pr_repo: repo, review_pr_number: 7, review_bot_id: "b" });
        }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("invalid targets and missing clones do not contact GitHub", async () => {
  const h = fixture();
  await h.run(({ review }) =>
    Effect.gen(function* () {
      for (const values of [
        { branch: "--upload-pack" },
        { branch: "a\nb" },
        { prNumber: 0 },
        { prNumber: 1.5 },
        { repo: "../app" },
        { repo: "https://evil.example/app" },
      ]) {
        expect((yield* Effect.result(review.openForReview({ ...input, ...values })))._tag).toBe("Failure");
      }
      expect(yield* Effect.result(review.openForReview({ ...input, repo: "acme/other" }))).toMatchObject({
        failure: { _tag: "RepoNotCloned", repo: "acme/other" },
      });
    }),
  );
  expect(h.calls).toHaveLength(0);
});

test("reads patches, states, replies and checks without leaking credentials", async () => {
  const comment = { id: 1, path: "a", side: "LEFT", line: 2, body: secret };
  const h = fixture({
    [`${pull}/files?per_page=100`]: ok([{ filename: "a", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+line" }]),
    [`${pull}/reviews?per_page=100`]: ok([{ id: 2, state: "CHANGES_REQUESTED", body: secret }]),
    [`${pull}/comments?per_page=100`]: ok([comment, { ...comment, id: 3, in_reply_to_id: 1 }]),
    [runs]: ok({
      check_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "failure", html_url: "javascript:bad" }],
    }),
  });
  const data = await h.run(({ review }) => review.getReview("t"));
  expect(data.files[0]?.patch).toContain("diff --git a/a b/a");
  expect(data.threads[0]?.comments).toHaveLength(2);
  expect(data.threads[0]?.side).toBe("LEFT");
  expect(data.reviews[0]?.state).toBe("changesRequested");
  expect(data.checks).toEqual([{ kind: "checkRun", name: "CI", status: "failed" }]);
  expect(JSON.stringify(data)).not.toContain(secret);
  expect(h.calls[0]?.headers.get("Authorization")).toBe(`Bearer ${secret}`);
});

for (const [event, state, expected] of [
  ["APPROVE", "APPROVED", "approved"],
  ["REQUEST_CHANGES", "CHANGES_REQUESTED", "changesRequested"],
  ["COMMENT", "COMMENTED", "commented"],
] as const) {
  test(event, async () => {
    const h = fixture({ [`${pull}/reviews`]: ok({ id: 42, state }) });
    const comments = [{ path: "a", line: 1, side: "RIGHT" as const, body: "texto" }];
    expect(await h.run(({ review }) => review.submitReview({ threadId: "t", event, body: "ok", comments }))).toEqual({
      reviewId: 42,
      state: expected,
    });
    expect(JSON.parse(h.calls.at(-1)?.body ?? "")).toEqual({ event, body: "ok", comments, commit_id: sha });
    expect(h.calls.at(-1)?.method).toBe("POST");
  });
}

test("head drift fails with 409 before any check or write", async () => {
  const h = fixture();
  const result = await h.run(({ review }) =>
    Effect.result(review.merge({ ...merge, expectedHeadSha: "b".repeat(40) })),
  );
  expect(result).toMatchObject({ failure: { _tag: "GitHubError", status: 409 } });
  expect(h.calls.map((c) => c.method)).toEqual(["GET"]);
});

test("rejects closed, merged, draft, unsafe URL and failed checks before PUT", async () => {
  for (const patch of [
    { state: "closed" },
    { state: "closed", merged: true },
    { draft: true },
    { html_url: "https://evil.example/pull/7" },
    {},
  ]) {
    const h = fixture({
      [pull]: ok({ ...detail, ...patch }),
      ...(Object.keys(patch).length === 0
        ? { [runs]: ok({ check_runs: [{ id: 1, name: "ci", status: "completed", conclusion: "failure" }] }) }
        : {}),
    });
    expect((await h.run(({ review }) => Effect.result(review.merge(merge))))._tag).toBe("Failure");
    expect(h.calls.some((c) => c.method === "PUT")).toBe(false);
    expect(h.merged).toEqual([]);
  }
});

test("GitHub conflicts, failures and unconfirmed responses never trigger cleanup or retries", async () => {
  for (const status of [405, 409, 500, 200]) {
    const h = fixture({ [endpoint]: { status, body: { merged: false, message: secret } } });
    await h.run(({ review, threads }) =>
      Effect.gen(function* () {
        const { exit, lines } = yield* Effect.promise(() => runCapturingLogs(review.merge(merge)));
        expect(exit._tag).toBe("Failure");
        expect(JSON.stringify({ exit, lines })).not.toContain(secret);
        expect((yield* threads.find("t")).pr?.state).toBe("open");
      }),
    );
    expect(h.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    expect(h.merged).toEqual([]);
  }
});

test("explicit merge pins the SHA, persists state, preserves branch and calls cleanup", async () => {
  const h = fixture({ [endpoint]: ok({ merged: true, sha: "c".repeat(40) }) });
  await h.run(({ review, threads, watcher, sql }) =>
    Effect.gen(function* () {
      expect(yield* review.merge({ ...merge, commitTitle: "Título" })).toEqual({ merged: true, sha: "c".repeat(40) });
      expect((yield* threads.find("t")).pr?.state).toBe("merged");
      expect((yield* watcher.status("t")).state).toBe("merged");
      expect((yield* sql`SELECT keep_local_branch FROM threads WHERE id='t'`)[0]).toEqual({ keep_local_branch: 1 });
    }),
  );
  expect(JSON.parse(h.calls.at(-1)?.body ?? "")).toEqual({ sha, merge_method: "squash", commit_title: "Título" });
  expect(h.merged).toEqual(["t"]);
});
