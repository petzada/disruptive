/**
 * Attachments of the composer (spec m1/04 §Composer › Imagens; docs/contracts/ade-rpc.md §Anexos).
 *
 * Layout of the attachments folder (`<dataDir>/attachments`):
 * - `<threadId>/<sha256>.<ext>`: the images of a thread. The id is the hash of the bytes plus the
 *   extension of the type read from the content, so the same image is stored once per thread, and
 *   the orchestrator reads `<threadId>/<attachmentId>` to send it to the agent;
 * - `_pending/<sha256>.<ext>`: images of a "Nova thread" draft, before the thread exists. `thread.create`
 *   copies the ones its message uses into the thread (`claim`). Left there longer than a week, they go;
 * - `files/<sha256 prefix>/<name>`: other files (not images), cited by their absolute path.
 *
 * Archiving keeps a thread's images (it can be reopened); a removed thread takes its folder with it.
 *
 * An id is only ever read inside the folder of the thread asked for, and only when it has the exact
 * shape `<64 hex>.<png|jpg|gif|webp>`: no path tricks, and no reading another thread's attachments.
 */
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  ATTACHMENT_MAX_BYTES,
  type AttachmentData,
  type AttachmentImageMime,
  AttachmentRejected,
  type AttachmentUploaded,
  NotFound,
  type Part,
} from "@disruptive/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { defaultDataDir } from "../config.ts";
import { ProjectEvents } from "../project/ProjectEvents.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ThreadService } from "../thread/ThreadService.ts";

/** Folder of the images of drafts of new threads. Thread ids are UUIDs, so no thread is called this. */
export const PENDING_DIR = "_pending";
/** Folder of the attachments that are not images. */
export const FILES_DIR = "files";
/** Pending images older than this are removed when the server starts. */
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

const EXTENSION: Readonly<Record<AttachmentImageMime, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
const MIME_OF_EXTENSION: Readonly<Record<string, AttachmentImageMime>> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const ID_PATTERN = /^[0-9a-f]{64}\.(png|jpg|gif|webp)$/;

/** True for an id with the shape this store makes (`<sha256>.<ext>`). */
export const isAttachmentId = (id: string): boolean => ID_PATTERN.test(id);

/** The image type of the bytes, read from their first bytes (not from what the client said). */
export function sniffImage(bytes: Uint8Array): AttachmentImageMime | undefined {
  const at = (index: number) => bytes[index];
  const ascii = (start: number, text: string) =>
    [...text].every((char, index) => at(start + index) === char.charCodeAt(0));
  if (
    bytes.length >= 8 &&
    at(0) === 0x89 &&
    ascii(1, "PNG") &&
    at(4) === 0x0d &&
    at(5) === 0x0a &&
    at(6) === 0x1a &&
    at(7) === 0x0a
  )
    return "image/png";
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) return "image/gif";
  if (bytes.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return undefined;
}

/** Characters Windows does not allow in a file name (control characters are refused too). */
const RESERVED = '<>:"/\\|?*';

/** A file name safe on Windows and elsewhere: no folders, no reserved characters, not empty. */
export function safeFileName(name: string | undefined): string {
  const base = basename((name ?? "").replaceAll("\\", "/"));
  const replaced = [...base].map((char) => (char.charCodeAt(0) < 0x20 || RESERVED.includes(char) ? "_" : char));
  const cleaned = replaced
    .join("")
    .replace(/[. ]+$/, "")
    .trim();
  const short = cleaned.length > 120 ? cleaned.slice(cleaned.length - 120) : cleaned;
  return short === "" || short === "." || short === ".." ? "arquivo" : short;
}

/** Decoded size of a base64 text, without decoding it. */
const base64Size = (text: string): number => {
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return Math.floor((text.length * 3) / 4) - padding;
};

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Writes through a temporary file, so a half-written attachment is never read. */
const writeOnce = async (path: string, bytes: Uint8Array) => {
  if (await exists(path)) return;
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, bytes);
  await rename(temporary, path).catch(async (error: unknown) => {
    await rm(temporary, { force: true });
    if (!(await exists(path))) throw error;
  });
};

export interface AttachmentUploadInput {
  readonly threadId?: string;
  readonly projectId?: string;
  readonly mime: string;
  readonly bytesBase64: string;
  readonly name?: string;
}

export interface AttachmentStoreOptions {
  /** Default `%LOCALAPPDATA%\disruptive\attachments`. */
  readonly attachmentsDir?: string;
  readonly now?: () => number;
}

export interface AttachmentStoreShape {
  readonly upload: (input: AttachmentUploadInput) => Effect.Effect<AttachmentUploaded, NotFound | AttachmentRejected>;
  readonly get: (input: {
    readonly threadId?: string;
    readonly attachmentId: string;
  }) => Effect.Effect<AttachmentData, NotFound>;
  /** Copies the pending images that `parts` use into the thread (the first message of a new thread). */
  readonly claim: (threadId: string, parts: ReadonlyArray<Part>) => Effect.Effect<void>;
  /** Removes pending images older than a week. */
  readonly sweepPending: Effect.Effect<void>;
}

export class AttachmentStore extends Context.Service<AttachmentStore, AttachmentStoreShape>()(
  "disruptive/ade/AttachmentStore",
) {}

export const make = (options: AttachmentStoreOptions = {}) =>
  Effect.gen(function* () {
    const threads = yield* ThreadService;
    const projects = yield* ProjectService;
    const events = yield* ProjectEvents;
    const root = options.attachmentsDir ?? join(defaultDataDir(), "attachments");
    const now = options.now ?? Date.now;

    /** Folder of the images of the thread, or of the drafts of the project's new thread. */
    const folderOf = (input: { readonly threadId?: string; readonly projectId?: string }) =>
      Effect.gen(function* () {
        if (input.threadId !== undefined) {
          const thread = yield* threads.find(input.threadId);
          return join(root, thread.id);
        }
        if (input.projectId !== undefined) {
          const all = yield* projects.list;
          if (!all.some((project) => project.id === input.projectId)) return yield* Effect.fail(new NotFound());
          return join(root, PENDING_DIR);
        }
        return yield* Effect.fail(new NotFound());
      });

    const upload: AttachmentStoreShape["upload"] = (input) =>
      Effect.gen(function* () {
        if (base64Size(input.bytesBase64) > ATTACHMENT_MAX_BYTES)
          return yield* Effect.fail(new AttachmentRejected({ reason: "size" }));
        const bytes = Buffer.from(input.bytesBase64, "base64");
        if (bytes.length > ATTACHMENT_MAX_BYTES) return yield* Effect.fail(new AttachmentRejected({ reason: "size" }));
        const folder = yield* folderOf(input);
        const hash = createHash("sha256").update(bytes).digest("hex");
        const declared = input.mime.toLowerCase();
        const sniffed = sniffImage(bytes);

        if (declared.startsWith("image/") && !declared.startsWith("image/svg")) {
          if (sniffed === undefined) return yield* Effect.fail(new AttachmentRejected({ reason: "type" }));
        }
        if (sniffed !== undefined) {
          const attachmentId = `${hash}.${EXTENSION[sniffed]}`;
          yield* Effect.promise(async () => {
            await mkdir(folder, { recursive: true });
            await writeOnce(join(folder, attachmentId), bytes);
          });
          return { attachmentId, kind: "image", mime: sniffed } satisfies AttachmentUploaded;
        }

        // Not an image: copied apart and cited by its path (the same content and name, the same path).
        if (bytes.length === 0) return yield* Effect.fail(new AttachmentRejected({ reason: "type" }));
        const folderOfFile = join(root, FILES_DIR, hash.slice(0, 16));
        const path = join(folderOfFile, safeFileName(input.name));
        yield* Effect.promise(async () => {
          await mkdir(folderOfFile, { recursive: true });
          await writeOnce(path, bytes);
        });
        return {
          attachmentId: hash,
          kind: "file",
          mime: declared === "" ? "application/octet-stream" : declared,
          path,
        } satisfies AttachmentUploaded;
      });

    const get: AttachmentStoreShape["get"] = (input) =>
      Effect.gen(function* () {
        const match = ID_PATTERN.exec(input.attachmentId);
        const mime = match === null ? undefined : MIME_OF_EXTENSION[match[1] ?? ""];
        if (mime === undefined) return yield* Effect.fail(new NotFound());
        const folder =
          input.threadId === undefined
            ? join(root, PENDING_DIR)
            : yield* threads.find(input.threadId).pipe(Effect.map((thread) => join(root, thread.id)));
        const bytes = yield* Effect.promise(() =>
          readFile(join(folder, input.attachmentId)).then(
            (buffer) => buffer,
            () => undefined,
          ),
        );
        if (bytes === undefined) return yield* Effect.fail(new NotFound());
        return { mime, bytesBase64: bytes.toString("base64") };
      });

    const claim: AttachmentStoreShape["claim"] = (threadId, parts) =>
      Effect.promise(async () => {
        const ids = parts.flatMap((part) =>
          part.type === "image" && isAttachmentId(part.attachmentId) ? [part.attachmentId] : [],
        );
        if (ids.length === 0) return;
        const folder = join(root, threadId);
        await mkdir(folder, { recursive: true });
        for (const id of ids) {
          const target = join(folder, id);
          if (await exists(target)) continue;
          // Copied, not moved: the same image may be in another draft.
          await copyFile(join(root, PENDING_DIR, id), target).catch(() => undefined);
        }
      });

    const sweepPending: AttachmentStoreShape["sweepPending"] = Effect.promise(async () => {
      const folder = join(root, PENDING_DIR);
      const names = await readdir(folder).catch(() => [] as string[]);
      for (const name of names) {
        const path = join(folder, name);
        const info = await stat(path).catch(() => undefined);
        if (info !== undefined && now() - info.mtimeMs > PENDING_MAX_AGE_MS) await rm(path, { force: true });
      }
    });

    yield* Effect.forkScoped(sweepPending);

    // A removed thread takes its images with it (archiving keeps them: the thread can be reopened).
    const subscription = yield* events.subscribe;
    yield* Stream.fromSubscription(subscription).pipe(
      Stream.runForEach((event) => {
        if (event.type !== "thread.removed" && event.type !== "thread.deleted") return Effect.void;
        const id = ((event.payload ?? {}) as Record<string, unknown>).id;
        if (typeof id !== "string" || id === "" || id === PENDING_DIR || id === FILES_DIR || id.includes(".."))
          return Effect.void;
        return Effect.promise(() => rm(join(root, basename(id)), { recursive: true, force: true }));
      }),
      Effect.forkScoped,
    );

    return AttachmentStore.of({ upload, get, claim, sweepPending });
  });

export const layer = (options: AttachmentStoreOptions = {}) => Layer.effect(AttachmentStore, make(options));
