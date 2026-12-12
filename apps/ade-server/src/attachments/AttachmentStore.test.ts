/**
 * `attachment.upload` / `attachment.get` against a real folder: a repository added as a project and two
 * threads. No network, no model.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ATTACHMENT_MAX_BYTES, type Thread } from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Scope from "effect/Scope";

import { layerServices } from "../persistence/index.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { gitEnv } from "../project/git.ts";
import * as ProjectServiceModule from "../project/ProjectService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { TitleGenerator } from "../textGeneration/TitleGenerator.ts";
import * as ThreadServiceModule from "../thread/ThreadService.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import {
  AttachmentStore,
  FILES_DIR,
  isAttachmentId,
  layer,
  PENDING_DIR,
  safeFileName,
  sniffImage,
} from "./AttachmentStore.ts";

let base: string;
beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "disruptive-attachments-test-")));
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
});

const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env: testEnv, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
};

let counter = 0;
const freshDir = (name: string) => {
  const dir = join(base, `${++counter}`, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** The smallest valid PNG header (the store only reads the signature). */
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = new TextEncoder().encode("GIF89a\u0001\u0000");
const WEBP = new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ");
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const fakeTitles = Layer.succeed(TitleGenerator, TitleGenerator.of({ generate: () => Effect.succeed("Anexos") }));
const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(References.MinimumLogLevel, "Error"));

interface Harness {
  readonly store: Context.Service.Shape<typeof AttachmentStore>;
  readonly dir: string;
  readonly projectId: string;
  readonly a: Thread;
  readonly b: Thread;
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
  exit<A, E>(effect: Effect.Effect<A, E>): Promise<Exit.Exit<A, E>>;
  dispose(): Promise<void>;
}

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose();
});

const makeHarness = async (): Promise<Harness> => {
  const repo = freshDir("app");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const dir = freshDir("attachments");
  const services = layer({ attachmentsDir: dir }).pipe(
    Layer.provideMerge(
      ThreadServiceModule.layer({ env: testEnv, worktreesDir: freshDir("worktrees"), titleTimeoutMs: 2000 }),
    ),
    Layer.provide(fakeTitles),
    Layer.provideMerge(ProjectServiceModule.layer({ env: testEnv })),
    Layer.provideMerge(layerServices),
    Layer.provideMerge(Sqlite.layerMemory),
  );
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(quiet(Layer.buildWithScope(services, scope)));
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromise(quiet(effect.pipe(Effect.provide(context as Context.Context<R>))));
  const exit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.runPromise(quiet(Effect.exit(effect.pipe(Effect.provide(context as Context.Context<R>)))));
  const created = await run(
    Effect.gen(function* () {
      const project = yield* (yield* ProjectService).addFolder(repo);
      const threads = yield* ThreadService;
      const a = yield* threads.create({ projectId: project.id, text: "A", mode: "folder" });
      const b = yield* threads.create({ projectId: project.id, text: "B", mode: "folder" });
      return { projectId: project.id, a, b };
    }),
  );
  const harness: Harness = {
    store: Context.get(context, AttachmentStore),
    dir,
    ...created,
    run,
    exit,
    dispose: () => Effect.runPromise(quiet(Scope.close(scope, Exit.void))),
  };
  harnesses.push(harness);
  return harness;
};

const failureTag = (exit: Exit.Exit<unknown, unknown>): string | undefined => {
  if (Exit.isSuccess(exit)) return undefined;
  const error = Exit.findErrorOption(exit);
  return error._tag === "Some" ? (error.value as { _tag: string })._tag : "defect";
};

const T = 60_000;

describe("sniffImage", () => {
  test("reads png, jpg, gif and webp from their first bytes, and nothing else", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(GIF)).toBe("image/gif");
    expect(sniffImage(WEBP)).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("<svg xmlns=...>"))).toBeUndefined();
    expect(sniffImage(new Uint8Array())).toBeUndefined();
  });
});

describe("safeFileName and isAttachmentId", () => {
  test("keeps only a plain file name", () => {
    expect(safeFileName("C:\\Users\\x\\relatorio.pdf")).toBe("relatorio.pdf");
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName('a<b>:"c?.txt')).toBe("a_b___c_.txt");
    expect(safeFileName("..")).toBe("arquivo");
    expect(safeFileName(undefined)).toBe("arquivo");
  });

  test("accepts only <sha256>.<ext>", () => {
    expect(isAttachmentId(`${"a".repeat(64)}.png`)).toBe(true);
    expect(isAttachmentId(`${"a".repeat(64)}.svg`)).toBe(false);
    expect(isAttachmentId(`../${"a".repeat(61)}.png`)).toBe(false);
    expect(isAttachmentId("x.png")).toBe(false);
  });
});

describe("AttachmentStore", () => {
  test(
    "saves an image in the thread's folder, by its hash, and serves it only to that thread",
    async () => {
      const h = await makeHarness();
      const uploaded = await h.run(h.store.upload({ threadId: h.a.id, mime: "image/png", bytesBase64: b64(PNG) }));
      expect(uploaded.kind).toBe("image");
      expect(uploaded.mime).toBe("image/png");
      expect(uploaded.attachmentId).toMatch(/^[0-9a-f]{64}\.png$/);
      expect(readFileSync(join(h.dir, h.a.id, uploaded.attachmentId))).toEqual(Buffer.from(PNG));

      // The same bytes, the same id.
      const again = await h.run(h.store.upload({ threadId: h.a.id, mime: "image/png", bytesBase64: b64(PNG) }));
      expect(again.attachmentId).toBe(uploaded.attachmentId);

      const data = await h.run(h.store.get({ threadId: h.a.id, attachmentId: uploaded.attachmentId }));
      expect(data).toEqual({ mime: "image/png", bytesBase64: b64(PNG) });

      // Another thread does not see it; nor do odd ids.
      expect(failureTag(await h.exit(h.store.get({ threadId: h.b.id, attachmentId: uploaded.attachmentId })))).toBe(
        "NotFound",
      );
      expect(
        failureTag(
          await h.exit(h.store.get({ threadId: h.b.id, attachmentId: `../${h.a.id}/${uploaded.attachmentId}` })),
        ),
      ).toBe("NotFound");
      expect(failureTag(await h.exit(h.store.get({ threadId: "nope", attachmentId: uploaded.attachmentId })))).toBe(
        "NotFound",
      );
    },
    T,
  );

  test(
    "the type comes from the content: a jpeg sent as png is a jpeg",
    async () => {
      const h = await makeHarness();
      const uploaded = await h.run(h.store.upload({ threadId: h.a.id, mime: "image/png", bytesBase64: b64(JPEG) }));
      expect(uploaded.mime).toBe("image/jpeg");
      expect(uploaded.attachmentId.endsWith(".jpg")).toBe(true);
    },
    T,
  );

  test(
    "refuses an image that is not png/jpg/gif/webp, one over 10 MB, and an unknown thread",
    async () => {
      const h = await makeHarness();
      const svg = b64(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"));
      const notImage = await h.exit(h.store.upload({ threadId: h.a.id, mime: "image/png", bytesBase64: svg }));
      expect(failureTag(notImage)).toBe("AttachmentRejected");
      if (Exit.isFailure(notImage)) {
        const error = Exit.findErrorOption(notImage);
        expect(error._tag === "Some" ? (error.value as { reason: string }).reason : undefined).toBe("type");
      }

      const big = new Uint8Array(ATTACHMENT_MAX_BYTES + 1);
      big.set(PNG);
      const tooBig = await h.exit(h.store.upload({ threadId: h.a.id, mime: "image/png", bytesBase64: b64(big) }));
      expect(failureTag(tooBig)).toBe("AttachmentRejected");

      const unknown = await h.exit(h.store.upload({ threadId: "nope", mime: "image/png", bytesBase64: b64(PNG) }));
      expect(failureTag(unknown)).toBe("NotFound");
      const nowhere = await h.exit(h.store.upload({ mime: "image/png", bytesBase64: b64(PNG) }));
      expect(failureTag(nowhere)).toBe("NotFound");
    },
    T,
  );

  test(
    "a new thread's image waits apart and is copied into the thread it creates",
    async () => {
      const h = await makeHarness();
      const uploaded = await h.run(
        h.store.upload({ projectId: h.projectId, mime: "image/webp", bytesBase64: b64(WEBP) }),
      );
      expect(existsSync(join(h.dir, PENDING_DIR, uploaded.attachmentId))).toBe(true);
      // Before the thread: served from the drafts.
      expect((await h.run(h.store.get({ attachmentId: uploaded.attachmentId }))).mime).toBe("image/webp");
      expect(failureTag(await h.exit(h.store.get({ threadId: h.b.id, attachmentId: uploaded.attachmentId })))).toBe(
        "NotFound",
      );

      await h.run(
        h.store.claim(h.b.id, [
          { type: "text", text: "olha" },
          { type: "image", attachmentId: uploaded.attachmentId, mime: "image/webp" },
        ]),
      );
      expect((await h.run(h.store.get({ threadId: h.b.id, attachmentId: uploaded.attachmentId }))).bytesBase64).toBe(
        b64(WEBP),
      );

      const unknownProject = await h.exit(
        h.store.upload({ projectId: "nope", mime: "image/webp", bytesBase64: b64(WEBP) }),
      );
      expect(failureTag(unknownProject)).toBe("NotFound");
    },
    T,
  );

  test(
    "another kind of file is copied apart and cited by its absolute path",
    async () => {
      const h = await makeHarness();
      const bytes = new TextEncoder().encode("a,b\n1,2\n");
      const uploaded = await h.run(
        h.store.upload({ threadId: h.a.id, mime: "text/csv", bytesBase64: b64(bytes), name: "..\\dados.csv" }),
      );
      expect(uploaded.kind).toBe("file");
      expect(uploaded.path).toBeDefined();
      const path = uploaded.path ?? "";
      expect(path.startsWith(join(h.dir, FILES_DIR))).toBe(true);
      expect(path.endsWith("dados.csv")).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("a,b\n1,2\n");
    },
    T,
  );
});
