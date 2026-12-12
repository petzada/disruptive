/**
 * `attachment` group: images (and other files) attached in the composer (spec m1/04 §Composer ›
 * Imagens; docs/contracts/ade-rpc.md §Anexos (1.4.2)).
 *
 * The bytes go up once, apart from the message (`attachment.upload`), and the message carries only
 * the id (`Part.Image { attachmentId, mime }`): the EventStore stays small and a queued message, an
 * edited one or "Tentar de novo" reuse the same file. `attachment.get` brings an image back for the
 * timeline (thumbnail and the enlarged view after a reload).
 */
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { AttachmentRejected, NotFound } from "../errors.ts";

/** Images Claude accepts. `image/jpg` is read as `image/jpeg`. */
export const ATTACHMENT_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const AttachmentImageMime = Schema.Literals(ATTACHMENT_IMAGE_MIMES);
export type AttachmentImageMime = typeof AttachmentImageMime.Type;

/** Largest attachment, in bytes (10 MB, spec m1/04). */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Most images in one message (spec m1/04). */
export const ATTACHMENT_MAX_PER_MESSAGE = 10;

/**
 * An uploaded attachment.
 * - `image`: goes in the message as `{ type: "image", attachmentId, mime }` (`mime` from the content,
 *   not from what the client said).
 * - `file` (anything else, dragged or picked): copied to the attachments folder and cited by its
 *   absolute `path`, as a `fileRef` (spec: "copiados para os anexos e referenciados pelo caminho").
 */
export const AttachmentUploaded = Schema.Struct({
  attachmentId: Schema.String,
  kind: Schema.Literals(["image", "file"]),
  mime: Schema.String,
  path: Schema.optionalKey(Schema.String),
});
export type AttachmentUploaded = typeof AttachmentUploaded.Type;

/**
 * Saves an attachment of `threadId` or, before the thread exists ("Nova thread"), of `projectId`: it
 * is held apart and moves to the thread when `thread.create` uses it. `name` is the file name (needed
 * for files that are not images). `NotFound`: neither the thread nor the project exists.
 * `AttachmentRejected`: over 10 MB, or `mime` says image and the bytes are not png/jpg/gif/webp.
 */
export const AttachmentUploadRpc = Rpc.make("attachment.upload", {
  payload: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    projectId: Schema.optionalKey(Schema.String),
    mime: Schema.String,
    bytesBase64: Schema.String,
    name: Schema.optionalKey(Schema.String),
  }),
  success: AttachmentUploaded,
  error: Schema.Union([NotFound, AttachmentRejected]),
});

export const AttachmentData = Schema.Struct({ mime: Schema.String, bytesBase64: Schema.String });
export type AttachmentData = typeof AttachmentData.Type;

/**
 * An image of `threadId` (without it: one held for a new thread). `NotFound` when the id is not an
 * image of that thread, so a thread cannot read another one's attachments.
 */
export const AttachmentGetRpc = Rpc.make("attachment.get", {
  payload: Schema.Struct({ threadId: Schema.optionalKey(Schema.String), attachmentId: Schema.String }),
  success: AttachmentData,
  error: NotFound,
});

export const AttachmentRpcs = RpcGroup.make(AttachmentUploadRpc, AttachmentGetRpc);
