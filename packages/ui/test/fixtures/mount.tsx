import { type JSX, render } from "@solidjs/web";
import { flush } from "solid-js";

export { flush };

export interface Mounted {
  readonly root: HTMLElement;
  readonly unmount: () => void;
}

/** Renders `view` into a fresh element attached to the document. */
export function mount(view: () => JSX.Element): Mounted {
  const root = document.createElement("div");
  document.body.append(root);
  const dispose = render(view, root);
  flush();
  return {
    root,
    unmount: () => {
      dispose();
      root.remove();
    },
  };
}

/** Lets pending microtasks, timers and Solid updates run. */
export async function settle(ms = 0): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  flush();
}

/** Polls until `check` holds (focus moves after two animation frames in Kobalte). */
export async function waitFor(check: () => boolean, timeout = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error("waitFor: timed out");
    await settle(10);
  }
}
