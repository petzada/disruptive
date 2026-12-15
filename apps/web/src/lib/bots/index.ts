import { useI18n } from "@disruptive/i18n";
import type { Element as SolidElement } from "solid-js";
import { createComponent, createEffect, onCleanup, onSettled } from "solid-js";
import { systemNotify } from "../context/notify.ts";
import { type BotsApi, createBotsApi, vpsConnectionState } from "./api.ts";
import { createInbox, InboxContext } from "./conversation.ts";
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
  type BotsApiTransport,
  type BotVpsConnectionState,
  botPresence,
  botVolumePath,
  createBotsApi,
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
  const api: BotsApi | undefined =
    "api" in props ? props.api : native?.api === undefined ? undefined : createBotsApi(native.api);
  const roster =
    props.roster ??
    createBotRosterController({
      api,
      initialConnection: vpsConnectionState(controller.state.link, controller.state.status === "paired"),
    });

  const i18n = useI18n();
  const inbox =
    api &&
    createInbox(
      api,
      () => controller.state.status === "paired" && controller.state.link.state === "online",
      (botId) => {
        systemNotify({
          title: (botId && roster.byId(botId)?.name) || i18n.t("bots.dm.notification"),
          body: i18n.t("bots.dm.newMessage"),
        });
      },
    );
  createEffect(
    () => controller.state.deviceId,
    (device) => {
      if (!device) inbox?.clear();
    },
  );
  createEffect(
    () => vpsConnectionState(controller.state.link, controller.state.status === "paired"),
    (next) => {
      if (props.roster === undefined) roster.setConnection(next);
      if (next === "connected") inbox?.reload();
    },
  );

  onSettled(() => {
    void controller.start();
    if (props.roster === undefined && api !== undefined && controller.state.status === "paired") {
      void roster.load();
    }
  });
  const unsubEvent = native?.onEvent((frame) => {
    roster.applyEvent(frame);
    inbox?.receive(frame);
  });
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
          return inbox === undefined
            ? props.children
            : createComponent(InboxContext, {
                value: inbox,
                get children() {
                  return props.children;
                },
              });
        },
      });
    },
  });
}
