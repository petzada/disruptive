/**
 * Tests for `handoff.*` (spec m3/02 §[3.2.1], §Regras de segurança 1–3 e 5):
 * - Path traversal, absolute paths, `.git`, NTFS ADS and directories (`InvalidPath`).
 * - Forbidden secret files: `.env*`, `*.pem`, `*.key`, `id_ed25519*` (`InvalidPath`).
 * - Symbolic links (inside and outside the worktree) refused (`InvalidPath`).
 * - Limits: max 10 files, 32 KB per file, 128 KB total, binary refusal (`InvalidPath`).
 * - `handoff.prepare`: git state, safe suggestedFiles filtering, CompactionSummarizer reuse and safe fallback.
 * - `handoff.pushBranch`: dirty worktree never commits silently (`WorktreeDirty`), explicit `commitMessage`
 *   commits and pushes, `allowDirty: true` pushes committed-only without committing.
 * - `handoff.recordSent`: idempotent `handed-off` marker in the local thread timeline.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HANDOFF_MAX_FILE_BYTES, HANDOFF_MAX_FILES, HANDOFF_MAX_TOTAL_BYTES, type Thread } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import { CompactionSummarizer, type SummaryRequest, type SummaryResult } from "../orchestration/compaction.ts";
import { layerServices as layerPersistenceServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as ThreadServiceModule from "../thread/ThreadService.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import { isForbiddenHandoffPath, readSafeExcerpts } from "./excerpts.ts";
import { HandoffService, type HandoffServiceOptions, layer, parseStructuredSummary } from "./service.ts";

const REMOTE_URL = "https://github.com/petzada/disruptive.git";

let base: string;
let counter = 0;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-handoff-test-")));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
}, 60_000);

const testEnv = gitEnv(process.env, {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GH_TOKEN: "",
  GITHUB_TOKEN: "",
});

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
    cwd,
    env: testEnv,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

const freshDir = (name: string) => {
  const dir = join(base, `${++counter}`, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const commitFile = (dir: string, file: string, content: string, message: string) => {
  const full = join(dir, file);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", message);
};

const makeGitRepoWithRemote = () => {
  const remote = freshDir("origin.git");
  git(remote, "init", "-q", "--bare", "-b", "main");
  const seed = freshDir("seed");
  git(seed, "init", "-q", "-b", "main");
  commitFile(seed, "README.md", "# disruptive\n", "init");
  commitFile(seed, "src/app.ts", "export const ok = true;\n", "add app");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "origin", "main");

  const repo = freshDir("repo");
  git(repo, "clone", "-q", remote, ".");
  // Rewrite GitHub HTTPS URL to the local bare repo so origin parses as `petzada/disruptive`.
  git(repo, "remote", "set-url", "origin", REMOTE_URL);
  git(repo, "config", `url.${remote.replaceAll("\\", "/")}.insteadOf`, REMOTE_URL);
  return { repo, remote };
};

const makeLocalRepoWithoutRemote = () => {
  const repo = freshDir("local-repo");
  git(repo, "init", "-q", "-b", "main");
  commitFile(repo, "README.md", "# local\n", "init");
  return repo;
};

const fakeTitles = Layer.succeed(
  TitleGenerator,
  TitleGenerator.of({ generate: () => Effect.succeed("Corrigir imposto") }),
);

interface TestAppOptions {
  readonly summarize?: (request: SummaryRequest) => Promise<SummaryResult>;
  readonly handoff?: HandoffServiceOptions;
}

const makeTestLayer = (options: TestAppOptions = {}) => {
  const worktreesDir = freshDir("worktrees");
  const summarizer = Layer.succeed(
    CompactionSummarizer,
    CompactionSummarizer.of({
      summarize:
        options.summarize ??
        (async () => ({
          summary: [
            "## Objective",
            "Corrigir cálculo de imposto no checkout.",
            "",
            "## Current state",
            "Ajustada a alíquota em src/app.ts e adicionados testes.",
            "",
            "## Next steps",
            "Validar cenários de isenção na VPS.",
          ].join("\n"),
          tokens: 42,
          via: "api",
        })),
    }),
  );

  const handoffLayer = layer({
    env: testEnv,
    token: { env: {}, ghToken: async () => null },
    ...options.handoff,
  }).pipe(Layer.provide(summarizer));

  return handoffLayer.pipe(
    Layer.provideMerge(ThreadServiceModule.layer({ worktreesDir, env: testEnv }).pipe(Layer.provide(fakeTitles))),
    Layer.provideMerge(ProjectServiceModule.layer({ env: testEnv })),
    Layer.provideMerge(layerPersistenceServices),
    Layer.provideMerge(Sqlite.layerMemory),
  );
};

const runWith = <A, E>(
  effect: Effect.Effect<A, E, HandoffService | ThreadService | ProjectService>,
  options: TestAppOptions = {},
) => Effect.runPromise(effect.pipe(Effect.provide(makeTestLayer(options))));

const runExit = <A, E>(
  effect: Effect.Effect<A, E, HandoffService | ThreadService | ProjectService>,
  options: TestAppOptions = {},
) => Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(makeTestLayer(options)))));

const createWorktreeThread = (repoPath: string, text = "Corrigir cálculo de imposto") =>
  Effect.gen(function* () {
    const projects = yield* ProjectService;
    const threads = yield* ThreadService;
    const project = yield* projects.addFolder(repoPath);
    const thread = yield* threads.create({ projectId: project.id, text });
    return { project, thread };
  });

const sha256Hex = (content: string) => createHash("sha256").update(content, "utf8").digest("hex");

// ---- Unit tests: forbidden patterns & summary parser ----

describe("handoff excerpts & summary helpers", () => {
  test("isForbiddenHandoffPath blocks .env*, *.pem, *.key, id_ed25519* and .git", () => {
    for (const bad of [
      ".env",
      ".env.local",
      ".env.production",
      "apps/web/.env.development",
      "cert.pem",
      "certs/server.PEM",
      "tls/private.key",
      "id_ed25519",
      "id_ed25519.pub",
      "keys/id_ed25519_deploy",
      "keys/id_rsa",
      ".git/config",
    ]) {
      expect(isForbiddenHandoffPath(bad)).toBe(true);
    }

    for (const good of ["src/tax.ts", "docs/notes.md", "env.example.ts", "keyboard.ts", "readme.txt"]) {
      expect(isForbiddenHandoffPath(good)).toBe(false);
    }
  });

  test("parseStructuredSummary extracts Objective, Current state/Decisions and Next steps", () => {
    const parsed = parseStructuredSummary(
      [
        "## Objective",
        "Corrigir imposto no checkout.",
        "",
        "## Decisions",
        "Usar arredondamento bancário.",
        "",
        "## Current state",
        "Código atualizado em src/tax.ts.",
        "",
        "## Next steps",
        "Rodar regressão completa.",
      ].join("\n"),
      "Fallback",
    );
    expect(parsed.objective).toBe("Corrigir imposto no checkout.");
    expect(parsed.done).toContain("Código atualizado em src/tax.ts.");
    expect(parsed.done).toContain("Usar arredondamento bancário.");
    expect(parsed.remaining).toBe("Rodar regressão completa.");
  });
});

// ---- Security tests: readSafeExcerpts ----

describe("handoff.readExcerpts security and limits", () => {
  test("refuses path traversal, absolute paths, .git and directories with InvalidPath", async () => {
    const outside = freshDir("outside");
    writeFileSync(join(outside, "secret.txt"), "top-secret");

    const root = freshDir("worktree");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/ok.ts"), "export const x = 1;\n");

    const invalidPaths = [
      "../outside/secret.txt",
      "src/../../outside/secret.txt",
      "/etc/passwd",
      "C:/Windows/win.ini",
      join(root, "src/ok.ts"),
      ".git/HEAD",
      "src",
      "src/ok.ts:ads",
      "src/ok\0.ts",
      "",
    ];

    for (const bad of invalidPaths) {
      await expect(readSafeExcerpts(root, [bad])).rejects.toMatchObject({ _tag: "InvalidPath" });
    }
  });

  test("refuses .env*, *.pem, *.key and id_ed25519* even when the file exists inside the worktree", async () => {
    const root = freshDir("secrets-wt");
    mkdirSync(join(root, "config"), { recursive: true });
    const forbiddenFiles = [
      ".env",
      ".env.local",
      "config/.env.production",
      "config/cert.pem",
      "config/private.key",
      "id_ed25519",
      "config/id_ed25519.pub",
    ];
    for (const rel of forbiddenFiles) {
      writeFileSync(join(root, rel), "SENSITIVE=1\n");
      await expect(readSafeExcerpts(root, [rel])).rejects.toMatchObject({ _tag: "InvalidPath" });
    }
  });

  test("refuses symlinks (both pointing outside and pointing inside the worktree)", async () => {
    const outside = freshDir("sym-outside");
    writeFileSync(join(outside, "leak.txt"), "outside-data");

    const root = freshDir("sym-wt");
    mkdirSync(join(root, "real-dir"), { recursive: true });
    writeFileSync(join(root, "real-dir/ok.txt"), "inside-data");

    // Directory junction always works on Windows without admin; also test file symlinks when permitted.
    const dirLink = join(root, "linked-dir");
    symlinkSync(join(root, "real-dir"), dirLink, process.platform === "win32" ? "junction" : "dir");
    await expect(readSafeExcerpts(root, ["linked-dir/ok.txt"])).rejects.toMatchObject({ _tag: "InvalidPath" });

    const outDirLink = join(root, "escape-dir");
    symlinkSync(outside, outDirLink, process.platform === "win32" ? "junction" : "dir");
    await expect(readSafeExcerpts(root, ["escape-dir/leak.txt"])).rejects.toMatchObject({ _tag: "InvalidPath" });

    let createdFileLink = false;
    try {
      symlinkSync(join(root, "real-dir/ok.txt"), join(root, "file-link.txt"), "file");
      createdFileLink = true;
    } catch {
      // On Windows without Developer Mode, file symlinks require elevation; junction tests above still cover it.
    }
    if (createdFileLink) {
      await expect(readSafeExcerpts(root, ["file-link.txt"])).rejects.toMatchObject({ _tag: "InvalidPath" });
    }
  });

  test("enforces max 10 files, 32 KB per file, 128 KB total and refuses binary files", async () => {
    const root = freshDir("limits-wt");
    for (let i = 0; i < 11; i += 1) {
      writeFileSync(join(root, `f${i}.txt`), `content-${i}`);
    }

    // 10 files succeed
    const tenPaths = Array.from({ length: HANDOFF_MAX_FILES }, (_, i) => `f${i}.txt`);
    const ten = await readSafeExcerpts(root, tenPaths);
    expect(ten).toHaveLength(10);
    expect(ten[0]).toEqual({ path: "f0.txt", excerpt: "content-0", sha256: sha256Hex("content-0") });

    // 11 files fail
    const elevenPaths = [...tenPaths, "f10.txt"];
    await expect(readSafeExcerpts(root, elevenPaths)).rejects.toMatchObject({ _tag: "InvalidPath" });

    // Exact 32 KB succeeds; 32 KB + 1 byte fails
    const exact32k = "a".repeat(HANDOFF_MAX_FILE_BYTES);
    writeFileSync(join(root, "exact32k.txt"), exact32k);
    const read32k = await readSafeExcerpts(root, ["exact32k.txt"]);
    expect(read32k[0]?.excerpt.length).toBe(HANDOFF_MAX_FILE_BYTES);

    writeFileSync(join(root, "over32k.txt"), "a".repeat(HANDOFF_MAX_FILE_BYTES + 1));
    await expect(readSafeExcerpts(root, ["over32k.txt"])).rejects.toMatchObject({ _tag: "InvalidPath" });

    // 4 x 32 KB = 128 KB succeeds; 5 x 30 KB = 150 KB fails
    for (let i = 0; i < 4; i += 1) {
      writeFileSync(join(root, `chunk32_${i}.txt`), "b".repeat(HANDOFF_MAX_FILE_BYTES));
    }
    const read128k = await readSafeExcerpts(root, ["chunk32_0.txt", "chunk32_1.txt", "chunk32_2.txt", "chunk32_3.txt"]);
    expect(read128k.reduce((sum, f) => sum + Buffer.byteLength(f.excerpt, "utf8"), 0)).toBe(HANDOFF_MAX_TOTAL_BYTES);

    for (let i = 0; i < 5; i += 1) {
      writeFileSync(join(root, `chunk30_${i}.txt`), "c".repeat(30 * 1024));
    }
    await expect(
      readSafeExcerpts(root, ["chunk30_0.txt", "chunk30_1.txt", "chunk30_2.txt", "chunk30_3.txt", "chunk30_4.txt"]),
    ).rejects.toMatchObject({ _tag: "InvalidPath" });

    // Binary file refused
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await expect(readSafeExcerpts(root, ["bin.dat"])).rejects.toMatchObject({ _tag: "InvalidPath" });

    // Missing file returns NotFound
    await expect(readSafeExcerpts(root, ["does-not-exist.txt"])).rejects.toMatchObject({ _tag: "NotFound" });
  });
});

// ---- Service tests: prepare, pushBranch, readExcerpts, recordSent ----

describe("HandoffService", () => {
  test("prepare returns git state, filtered suggestedFiles and structured summary without side effects", async () => {
    const { repo } = makeGitRepoWithRemote();
    const result = await runWith(
      Effect.gen(function* () {
        const { thread } = yield* createWorktreeThread(repo, "Corrigir imposto");
        const wt = thread.workspace.path;

        // Add one committed change, one dirty safe file and forbidden secret files.
        commitFile(wt, "src/tax.ts", "export const rate = 0.15;\n", "feat: tax rate");
        writeFileSync(join(wt, "notes.md"), "Resumo local\n");
        writeFileSync(join(wt, ".env"), "SECRET_KEY=abc\n");
        writeFileSync(join(wt, "private.key"), "-----BEGIN PRIVATE KEY-----\n");

        const threads = yield* ThreadService;
        yield* threads.addSystemPart(thread.id, { type: "fileRef", path: "src/app.ts" });

        const handoff = yield* HandoffService;
        const prepared = yield* handoff.prepare(thread.id);
        return { thread, prepared };
      }),
    );

    expect(result.prepared.threadId).toBe(result.thread.id);
    expect(result.prepared.repo).toBe("petzada/disruptive");
    expect(result.prepared.branch).toStartWith("dsr/");
    expect(result.prepared.dirty).toBe(true);
    expect(result.prepared.unpushedCommits).toBe(1);
    expect(result.prepared.generatedBy).toBe("api");
    expect(result.prepared.summary).toEqual({
      objective: "Corrigir cálculo de imposto no checkout.",
      done: "Ajustada a alíquota em src/app.ts e adicionados testes.",
      remaining: "Validar cenários de isenção na VPS.",
    });

    const suggestedPaths = result.prepared.suggestedFiles.map((file) => file.path);
    expect(suggestedPaths).toContain("notes.md");
    expect(suggestedPaths).toContain("src/app.ts");
    expect(suggestedPaths).not.toContain(".env");
    expect(suggestedPaths).not.toContain("private.key");
  });

  test("prepare falls back cleanly without dumping raw transcript when summarizer fails", async () => {
    const { repo } = makeGitRepoWithRemote();
    const prepared = await runWith(
      Effect.gen(function* () {
        const { thread } = yield* createWorktreeThread(repo, "Investigar bug raro");
        const threads = yield* ThreadService;
        yield* threads.addSystemPart(thread.id, { type: "text", text: "TRANSCRICAO_BRUTA_PROIBIDA_12345" });
        const handoff = yield* HandoffService;
        return yield* handoff.prepare(thread.id);
      }),
      {
        summarize: async () => {
          throw new Error("API unavailable");
        },
      },
    );

    expect(prepared.generatedBy).toBe("fallback");
    expect(prepared.summary.objective).toBe("Corrigir imposto");
    expect(prepared.summary.done).not.toContain("TRANSCRICAO_BRUTA_PROIBIDA_12345");
    expect(prepared.summary.remaining).not.toContain("TRANSCRICAO_BRUTA_PROIBIDA_12345");
  });

  test("pushBranch refuses dirty worktree with WorktreeDirty and never commits silently", async () => {
    const { repo, remote } = makeGitRepoWithRemote();
    let worktreePath = "";
    let headBefore = "";

    const exit = await runExit(
      Effect.gen(function* () {
        const { thread } = yield* createWorktreeThread(repo);
        worktreePath = thread.workspace.path;
        commitFile(worktreePath, "src/tax.ts", "export const rate = 0.1;\n", "feat: initial tax");
        headBefore = git(worktreePath, "rev-parse", "HEAD");

        // Leave uncommitted changes in the worktree.
        writeFileSync(join(worktreePath, "draft.txt"), "uncommitted change\n");

        const handoff = yield* HandoffService;
        return yield* handoff.pushBranch({ threadId: thread.id });
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = exit.cause.reasons.find((r) => r._tag === "Fail");
      expect(failure && failure._tag === "Fail" ? (failure.error as { _tag: string })._tag : null).toBe(
        "WorktreeDirty",
      );
    }
    // Verify no silent commit happened and nothing was pushed.
    expect(git(worktreePath, "rev-parse", "HEAD")).toBe(headBefore);
    expect(git(worktreePath, "status", "--porcelain")).toContain("draft.txt");
    expect(git(remote, "branch", "--list", "dsr/*")).toBe("");
  });

  test("pushBranch commits and pushes when commitMessage is explicitly confirmed, or pushes committed-only with allowDirty", async () => {
    const { repo, remote } = makeGitRepoWithRemote();

    // Case 1: allowDirty pushes existing commits without committing dirty changes.
    const onlyCommitted = await runWith(
      Effect.gen(function* () {
        const { thread } = yield* createWorktreeThread(repo, "Caso sujo sem commit");
        const wt = thread.workspace.path;
        commitFile(wt, "src/one.ts", "export const one = 1;\n", "feat: one");
        const committedSha = git(wt, "rev-parse", "HEAD");
        writeFileSync(join(wt, "wip.txt"), "still wip\n");

        const handoff = yield* HandoffService;
        const pushed = yield* handoff.pushBranch({ threadId: thread.id, allowDirty: true });
        return { wt, committedSha, pushed };
      }),
    );

    expect(onlyCommitted.pushed.pushed).toBe(true);
    expect(onlyCommitted.pushed.commitSha).toBe(onlyCommitted.committedSha);
    expect(git(onlyCommitted.wt, "status", "--porcelain")).toContain("wip.txt");
    expect(git(remote, "rev-parse", `refs/heads/${onlyCommitted.pushed.branch}`)).toBe(onlyCommitted.committedSha);

    // Case 2: explicit commitMessage stages, commits and pushes.
    const withCommit = await runWith(
      Effect.gen(function* () {
        const { thread } = yield* createWorktreeThread(repo, "Caso com commit explicito");
        const wt = thread.workspace.path;
        writeFileSync(join(wt, "src/two.ts"), "export const two = 2;\n");

        const handoff = yield* HandoffService;
        const pushed = yield* handoff.pushBranch({
          threadId: thread.id,
          commitMessage: "feat(handoff): salva rascunho antes de passar caso",
        });
        return { wt, pushed };
      }),
    );

    expect(withCommit.pushed.pushed).toBe(true);
    expect(git(withCommit.wt, "status", "--porcelain")).toBe("");
    expect(git(withCommit.wt, "log", "-1", "--format=%s")).toBe("feat(handoff): salva rascunho antes de passar caso");
    expect(git(remote, "rev-parse", `refs/heads/${withCommit.pushed.branch}`)).toBe(withCommit.pushed.commitSha);
  });

  test("pushBranch fails with NoRemote when the repository has no origin", async () => {
    const localRepo = makeLocalRepoWithoutRemote();
    const exit = await runExit(
      Effect.gen(function* () {
        const { thread } = yield* createWorktreeThread(localRepo, "Sem remoto");
        const handoff = yield* HandoffService;
        return yield* handoff.pushBranch({ threadId: thread.id });
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = exit.cause.reasons.find((r) => r._tag === "Fail");
      expect(failure && failure._tag === "Fail" ? (failure.error as { _tag: string })._tag : null).toBe("NoRemote");
    }
  });

  test("readExcerpts through HandoffService reads valid files and blocks forbidden ones", async () => {
    const { repo } = makeGitRepoWithRemote();
    const result = await runWith(
      Effect.gen(function* () {
        const { thread } = yield* createWorktreeThread(repo, "Ler trechos");
        writeFileSync(join(thread.workspace.path, ".env"), "SECRET=1\n");
        const handoff = yield* HandoffService;
        const ok = yield* handoff.readExcerpts({ threadId: thread.id, paths: ["src/app.ts", "src/app.ts"] });
        const denied = yield* Effect.flip(handoff.readExcerpts({ threadId: thread.id, paths: [".env"] }));
        return { ok, denied };
      }),
    );

    expect(result.ok.files).toEqual([
      {
        path: "src/app.ts",
        excerpt: "export const ok = true;\n",
        sha256: sha256Hex("export const ok = true;\n"),
      },
    ]);
    expect(result.denied._tag).toBe("InvalidPath");
  });

  test("recordSent is idempotent for the same handoffId and records distinct markers for different ids", async () => {
    const { repo } = makeGitRepoWithRemote();
    const result = await runWith(
      Effect.gen(function* () {
        const { thread } = yield* createWorktreeThread(repo, "Registrar envio");
        const handoff = yield* HandoffService;
        const threads = yield* ThreadService;

        const first = yield* handoff.recordSent({
          threadId: thread.id,
          handoffId: "handoff-uuid-1",
          botName: "Jev",
          projectName: "Disruptive",
        });
        const second = yield* handoff.recordSent({
          threadId: thread.id,
          handoffId: "handoff-uuid-1",
          botName: "Jev",
          projectName: "Disruptive",
        });
        const third = yield* handoff.recordSent({
          threadId: thread.id,
          handoffId: "handoff-uuid-2",
          botName: "Ana",
          projectName: "Pessoal",
        });

        const detail = yield* threads.get(thread.id);
        return { first, second, third, detail, thread: thread as Thread };
      }),
    );

    expect(result.second.messageId).toBe(result.first.messageId);
    expect(result.third.messageId).not.toBe(result.first.messageId);

    const markers = result.detail.messages.flatMap((message) =>
      message.parts.filter((part) => part.type === "marker" && part.kind === "handed-off"),
    );
    expect(markers).toHaveLength(2);
    expect(markers[0]).toEqual({
      type: "marker",
      kind: "handed-off",
      botName: "Jev",
      projectName: "Disruptive",
      handoffId: "handoff-uuid-1",
    });
    expect(markers[1]).toEqual({
      type: "marker",
      kind: "handed-off",
      botName: "Ana",
      projectName: "Pessoal",
      handoffId: "handoff-uuid-2",
    });
  });
});
