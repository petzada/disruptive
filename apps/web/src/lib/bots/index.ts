import type { Element as SolidElement } from "solid-js";
import { createComponent, createEffect, onCleanup, onSettled } from "solid-js";

import { type BotsApi, vpsConnectionState } from "./api.ts";
import { type BotsNative, desktopBots } from "./native.ts";
import { type BotRosterController, BotRosterProvider, createBotRosterController } from "./roster.ts";
import { BotsContext, type BotsController, createBotsController } from "./store.ts";

export {
  type Bot,
  type BotCreated,
  type BotCreateRequest,
  type BotList,
  type BotPatchRequest,
  type BotStatus,
  type BotsApi,
  type BotVpsConnectionState,
  botPresence,
  botVolumePath,
  type DmOpened,
  generateIdempotencyKey,
  httpBotsApi,
  vpsConnectionState,
} from "./api.ts";
export {
  type BotMutationResult,
  BotRosterContext,
  type BotRosterController,
  type BotRosterOptions,
  BotRosterProvider,
  type BotRosterState,
  type BotRosterStatus,
  createBotRosterController,
  useBotRoster,
} from "./roster.ts";
export { BotsContext, type BotsController, createBotsController, useBots } from "./store.ts";

export interface BotsProviderProps {
  /** Injected in tests. Defaults to the desktop shell's link (`undefined` outside Tauri). */
  readonly native?: BotsNative | undefined;
  readonly controller?: BotsController;
  readonly api?: BotsApi | undefined;
  readonly roster?: BotRosterController;
  readonly children?: SolidElement;
}

/**
 * Creates the app's link with the bots VPS and starts it after mount: reopening the app finds the pairing
 * in the vault (through the native side) and dials the events again. The ADE does not wait for it.
 */
export function BotsProvider(props: BotsProviderProps): SolidElement {
  const native = "native" in props ? props.native : desktopBots();
  const controller = props.controller ?? createBotsController(native);
  const roster =
    props.roster ??
    createBotRosterController({
      api: props.api,
      initialConnection: vpsConnectionState(controller.state.link, controller.state.status === "paired"),
    });

  createEffect(
    () => vpsConnectionState(controller.state.link, controller.state.status === "paired"),
    (next) => {
      if (props.roster !== undefined) return;
      roster.setConnection(next);
    },
  );

  onSettled(() => {
    void controller.start();
    if (props.roster === undefined && props.api !== undefined) {
      void roster.load();
    }
  });
  const unsubEvent = native?.onEvent((frame) => roster.applyEvent(frame));
  onCleanup(() => {
    unsubEvent?.();
    controller.dispose();
  });
  return createComponent(BotsContext, {
    value: controller,
    get children() {
      return createComponent(BotRosterProvider, {
        controller: roster,
        get children() {
          return props.children;
        },
      });
    },
  });
}
