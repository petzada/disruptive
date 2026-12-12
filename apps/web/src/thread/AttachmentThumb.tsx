/**
 * The picture of an attached image (composer chip, user message in the timeline): the image once its
 * URL is known (`lib/composer/attachments.ts`), else the photo icon.
 */
import type { AttachmentData } from "@disruptive/contracts";
import { Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal, Show } from "solid-js";

import { attachmentUrl } from "../lib/composer/attachments.ts";

export function AttachmentThumb(props: {
  readonly attachmentId: string;
  /** Loads the image from the server. Without it, only a just-attached image (known locally) shows. */
  readonly load?: ((attachmentId: string) => Promise<AttachmentData>) | undefined;
  readonly alt: string;
  readonly class?: string | undefined;
  /** Tells the caller the URL (the enlarged view reuses it). */
  readonly onUrl?: ((url: string) => void) | undefined;
  /** The image could not be loaded (gone, or no server). */
  readonly onFailed?: (() => void) | undefined;
}): JSX.Element {
  const [src, setSrc] = createSignal<string | undefined>(undefined);
  // The URL comes from outside (an object URL or the server).
  createEffect(
    () => props.attachmentId,
    (id) => {
      let alive = true;
      const load = props.load;
      setSrc(undefined);
      void attachmentUrl(id, () => (load === undefined ? Promise.reject(new Error("no loader")) : load(id))).then(
        (url) => {
          if (!alive) return;
          setSrc(url);
          props.onUrl?.(url);
        },
        () => {
          if (alive) props.onFailed?.();
        },
      );
      return () => {
        alive = false;
      };
    },
  );
  return (
    <Show when={src()} fallback={<Icon name="photo" class={props.class} />}>
      {(url) => <img class={props.class} src={url()} alt={props.alt} draggable={false} />}
    </Show>
  );
}
