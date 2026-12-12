/**
 * Attachments of the composer (spec m1/04 §Composer › Imagens): what may be attached, how a file
 * becomes the base64 of `attachment.upload`, and the object URLs of the thumbnails.
 *
 * - Images: png, jpg, gif and webp, up to 10 MB each and 10 per message. Other image types (svg, bmp,
 *   heic...) are refused with the reason.
 * - Any other file (up to 10 MB) is copied to the attachments by the server and cited by its path, as
 *   a chip `@caminho` (the browser does not tell where a dropped file lives, so it is always a copy).
 */
import {
  ATTACHMENT_IMAGE_MIMES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_PER_MESSAGE,
  type AttachmentData,
  type AttachmentImageMime,
  type AttachmentUploaded,
} from "@disruptive/contracts";

/** What the composer needs from the server. */
export interface AttachmentApi {
  readonly upload: (input: {
    readonly mime: string;
    readonly bytesBase64: string;
    readonly name: string;
  }) => Promise<AttachmentUploaded>;
  /** An image by id (a thumbnail after a reload). */
  readonly load: (attachmentId: string) => Promise<AttachmentData>;
}

export interface FileLike {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

export type Rejection = "type" | "size" | "count";

const BY_EXTENSION: Readonly<Record<string, AttachmentImageMime>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** The accepted image type of a file, from its type or (when the system gave none) its extension. */
export function imageMimeOf(file: Pick<FileLike, "name" | "type">): AttachmentImageMime | undefined {
  const type = file.type.toLowerCase() === "image/jpg" ? "image/jpeg" : file.type.toLowerCase();
  if ((ATTACHMENT_IMAGE_MIMES as ReadonlyArray<string>).includes(type)) return type as AttachmentImageMime;
  if (type !== "") return undefined;
  const extension = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase();
  return extension === undefined ? undefined : BY_EXTENSION[extension];
}

export interface FilePlan<F extends FileLike> {
  readonly accepted: ReadonlyArray<{ readonly file: F; readonly kind: "image" | "file" }>;
  readonly rejected: ReadonlyArray<{ readonly file: F; readonly reason: Rejection }>;
}

/**
 * Splits the files of a paste, drop or pick into what goes up and what is refused, in order.
 * `images`: images the message already has (and those on their way), for the limit of 10.
 */
export function planFiles<F extends FileLike>(files: ReadonlyArray<F>, images: number): FilePlan<F> {
  const accepted: Array<{ file: F; kind: "image" | "file" }> = [];
  const rejected: Array<{ file: F; reason: Rejection }> = [];
  let count = images;
  for (const file of files) {
    if (file.size > ATTACHMENT_MAX_BYTES) {
      rejected.push({ file, reason: "size" });
      continue;
    }
    if (imageMimeOf(file) !== undefined) {
      if (count >= ATTACHMENT_MAX_PER_MESSAGE) {
        rejected.push({ file, reason: "count" });
        continue;
      }
      count++;
      accepted.push({ file, kind: "image" });
      continue;
    }
    if (file.type.toLowerCase().startsWith("image/") || file.size === 0) {
      rejected.push({ file, reason: "type" });
      continue;
    }
    accepted.push({ file, kind: "file" });
  }
  return { accepted, rejected };
}

/** Base64 of bytes, in chunks (no call with millions of arguments). */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export async function fileToBase64(file: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await file.arrayBuffer()));
}

// ---- thumbnails ----

/** Object URLs by attachment id. The id is the hash of the bytes, so one URL serves every thread. */
const urls = new Map<string, Promise<string>>();
const MAX_URLS = 200;

const remember = (attachmentId: string, url: Promise<string>) => {
  urls.set(attachmentId, url);
  // The oldest go first (and their URLs are released).
  while (urls.size > MAX_URLS) {
    const [oldest, value] = urls.entries().next().value as [string, Promise<string>];
    urls.delete(oldest);
    void value.then(
      (old) => URL.revokeObjectURL(old),
      () => {},
    );
  }
};

/** The URL of a file just attached (no round trip to show its thumbnail). */
export function rememberLocal(attachmentId: string, file: Blob): void {
  if (urls.has(attachmentId)) return;
  remember(attachmentId, Promise.resolve(URL.createObjectURL(file)));
}

/** The URL of an image, loaded once. A failed load is forgotten, so the next try asks again. */
export function attachmentUrl(attachmentId: string, load: () => Promise<AttachmentData>): Promise<string> {
  const known = urls.get(attachmentId);
  if (known !== undefined) return known;
  const url = load().then((data) =>
    URL.createObjectURL(new Blob([base64ToBytes(data.bytesBase64)], { type: data.mime })),
  );
  remember(attachmentId, url);
  url.catch(() => {
    if (urls.get(attachmentId) === url) urls.delete(attachmentId);
  });
  return url;
}
