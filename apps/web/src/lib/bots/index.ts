import { useI18n } from "@disruptive/i18n";
import type { Element as SolidElement } from "solid-js";
import { createComponent, createEffect, onCleanup, onSettled } from "solid-js";
import { systemNotify } from "../context/notify.ts";
import { type BotsApi, createBotsApi, vpsConnectionState } from "./api.ts";
import { type BotApprovalsController, BotApprovalsProvider, createBotApprovalsController } from "./approvals.ts";
import { type BoardController, BoardProvider, createBoardController } from "./board.ts";
import { createInbox, InboxContext } from "./conversation.ts";
import { createDecisionsController, type DecisionsController, DecisionsProvider } from "./decisions.ts";
import { type BotsNative, desktopBots } from "./native.ts";
import { type BotProjectsController, BotProjectsProvider, createBotProjectsController } from "./projects.ts";
import { type BotRosterController, BotRosterProvider, createBotRosterController } from "./roster.ts";
import { BotSearchContext } from "./search.ts";
import { BotsContext, type BotsController, createBotsController } from "./store.ts";
import { createVault } from "./vault.ts";

export {
  type Bot,
  type BotApprovalCard,
  type BotApprovalDecisionKind,
  type BotApprovalDecisionRequest,
  type BotApprovalList,
  type BotApprovalRisk,
  type BotApprovalState,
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
  type ListBotApprovalsOptions,
  vpsConnectionState,
} from "./api.ts";
export {
  type BotApprovalDecisionResult,
  BotApprovalsContext,
  type BotApprovalsController,
  type BotApprovalsOptions,
  BotApprovalsProvider,
  type BotApprovalsState,
  type BotApprovalsStatus,
  createBotApprovalsController,
  effectiveApprovalState,
  isApprovalPending,
  useBotApprovals,
} from "./approvals.ts";
export {
  BoardContext,
  type BoardController,
  BoardProvider,
  createBoardController,
  useBoard,
} from "./board.ts";
export {
  createDecisionsController,
  type DecisionsController,
  DecisionsProvider,
  useDecisions,
} from "./decisions.ts";
export {
  type BotProjectGroup,
  BotProjectsContext,
  type BotProjectsController,
  BotProjectsProvider,
  type BotProjectsState,
  createBotProjectsController,
  groupBotsByProject,
  useBotProjects,
} from "./projects.ts";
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
export {
  type BotSearch,
  BotSearchContext,
  type BotSearchInput,
  searchPath,
  useBotSearch,
  vpsSearchTerm,
} from "./search.ts";
export { BotsContext, type BotsController, createBotsController, useBots } from "./store.ts";

export interface BotsProviderProps {
  /** Injected in tests. Defaults to the desktop shell's link (`undefined` outside Tauri). */
  readonly native?: BotsNative | undefined;
  readonly controller?: BotsController;
  readonly api?: BotsApi | undefined;
  readonly roster?: BotRosterController;
  readonly approvals?: BotApprovalsController;
  readonly projects?: BotProjectsController;
  readonly decisions?: DecisionsController;
  readonly board?: BoardController;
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
  const online = () => controller.state.status === "paired" && controller.state.link.state === "online";
  const roster =
    props.roster ??
    createBotRosterController({
      api,
      initialConnection: vpsConnectionState(controller.state.link, controller.state.status === "paired"),
    });
  const approvals =
    props.approvals ??
    createBotApprovalsController({
      api,
      online,
    });

  const projects = props.projects ?? createBotProjectsController({ api: api?.botProjects, online });
  const decisions =
    props.decisions ?? createDecisionsController({ api: api?.decisions, routines: api?.routines, online });

  const board = props.board ?? createBoardController({ api: api?.board, online });

  const i18n = useI18n();
  const inbox =
    api &&
    createInbox(
      api,
      online,
      (botId) => {
        systemNotify({
          title: (botId && roster.byId(botId)?.name) || i18n.t("bots.dm.notification"),
          body: i18n.t("bots.dm.newMessage"),
        });
      },
      native?.api && createVault(native.api),
    );
  createEffect(
    () => controller.state.deviceId,
    (device) => {
      if (!device) {
        inbox?.clear();
        if (props.approvals === undefined) approvals.clear();
        if (props.projects === undefined) projects.clear();
        if (props.decisions === undefined) decisions.clear();
        if (props.board === undefined) board.clear();
      }
    },
  );
  createEffect(
    () => vpsConnectionState(controller.state.link, controller.state.status === "paired"),
    (next) => {
      if (props.roster === undefined) roster.setConnection(next);
      if (next === "connected") {
        inbox?.reload();
        if (props.approvals === undefined) void approvals.load();
        if (props.projects === undefined) void projects.load();
        if (props.decisions === undefined) void decisions.load();
        if (props.board === undefined) void board.load();
      }
    },
  );

  onSettled(() => {
    void controller.start();
    if (props.roster === undefined && api !== undefined && controller.state.status === "paired") {
      void roster.load();
    }
    if (props.approvals === undefined && api !== undefined && online()) {
      void approvals.load();
    }
    if (props.projects === undefined && api !== undefined && online()) {
      void projects.load();
    }
    if (props.decisions === undefined && api !== undefined && online()) {
      void decisions.load();
    }
  });
  const unsubEvent = native?.onEvent((frame) => {
    roster.applyEvent(frame);
    approvals.applyEvent(frame);
    projects.applyEvent(frame);
    decisions.applyEvent(frame);
    board.applyEvent(frame);
    inbox?.receive(frame);
  });
  onCleanup(() => {
    unsubEvent?.();
    if (props.approvals === undefined) approvals.dispose();
    if (props.decisions === undefined) decisions.dispose();
    controller.dispose();
  });
  return createComponent(BotsContext, {
    value: controller,
    get children() {
      return createComponent(BotRosterProvider, {
        controller: roster,
        get children() {
          return createComponent(BotApprovalsProvider, {
            controller: approvals,
            get children() {
              return createComponent(BotProjectsProvider, {
                controller: projects,
                get children() {
                  return createComponent(DecisionsProvider, {
                    controller: decisions,
                    get children() {
                      return createComponent(BoardProvider, {
                        controller: board,
                        get children() {
                          return createComponent(BotSearchContext, {
                            value: api?.search,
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
                    },
                  });
                },
              });
            },
          });
        },
      });
    },
  });
}
