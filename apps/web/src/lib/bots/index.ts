import type { Element as SolidElement } from "solid-js";
import { createComponent, onCleanup, onSettled } from "solid-js";

import { type BotsNative, desktopBots } from "./native.ts";
import { BotsContext, type BotsController, createBotsController } from "./store.ts";

export { BotsContext, type BotsController, createBotsController, useBots } from "./store.ts";

export interface BotsProviderProps {
  /** Injected in tests. Defaults to the desktop shell's link (`undefined` outside Tauri). */
  readonly native?: BotsNative | undefined;
  readonly controller?: BotsController;
  readonly children?: SolidElement;
}

/**
 * Creates the app's link with the bots VPS and starts it after mount: reopening the app finds the pairing
 * in the vault (through the native side) and dials the events again. The ADE does not wait for it.
 */
export function BotsProvider(props: BotsProviderProps): SolidElement {
  const controller = props.controller ?? createBotsController("native" in props ? props.native : desktopBots());
  onSettled(() => {
    void controller.start();
  });
  onCleanup(() => controller.dispose());
  return createComponent(BotsContext, {
    value: controller,
    get children() {
      return props.children;
    },
  });
}
