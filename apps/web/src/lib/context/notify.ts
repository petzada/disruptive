/**
 * System notifications of the threads (spec m1/07 §CI e reviews: "uma notificação do sistema avisa
 * quando o CI falha ou chega um review, com a janela sem foco"; spec m1/02 §Limpeza automática: "PR
 * mergeada; há mudanças locais"). Only with the window out of focus: with it in focus, the tab and
 * the header chip already show it.
 *
 * - `pr.updated` with `notify` → "CI falhou" (with the failed checks) and/or "Novo review" (with the
 *   reviewers). Names of checks and reviewers are external text: they go into the body as plain text.
 * - `notification` (ephemeral, from the server) → only the keys this module knows; others are ignored.
 *
 * Inside Tauri the notification goes through `@tauri-apps/plugin-notification` (the desktop shell has
 * the plugin and the `notification:default` permission); in the browser, through the Notification API,
 * asking for the permission the first time.
 */
import type { AdeEvent, PrNotify } from "@disruptive/contracts";
import type { I18n, TranslationKey } from "@disruptive/i18n";

import { isTauri } from "../ade/source.ts";

export interface SystemNotice {
  readonly title: string;
  readonly body: string;
  readonly threadId?: string | undefined;
}

type Translate = I18n["t"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** The notices of one `pr.updated` with `notify`: one per reason. */
export function prNotices(
  t: Translate,
  payload: { readonly threadId: string; readonly pr: { readonly number: number }; readonly notify?: PrNotify },
  threadTitle: string | undefined,
): SystemNotice[] {
  const notify = payload.notify;
  if (notify === undefined) return [];
  const title = threadTitle ?? t("notifications.prFallback", { number: payload.pr.number });
  const notices: SystemNotice[] = [];
  if (notify.reasons.includes("ciFailed")) {
    const checks = notify.failedChecks.join(", ");
    notices.push({
      title: t("notifications.ciFailed.title", { number: payload.pr.number }),
      body:
        checks === ""
          ? t("notifications.ciFailed.body", { title })
          : t("notifications.ciFailed.bodyChecks", { title, checks, count: notify.failedChecks.length }),
      threadId: payload.threadId,
    });
  }
  if (notify.reasons.includes("review")) {
    const reviewers = notify.reviewers.join(", ");
    notices.push({
      title: t("notifications.review.title", { number: payload.pr.number }),
      body:
        reviewers === ""
          ? t("notifications.review.body", { title })
          : t("notifications.review.bodyFrom", { title, reviewers, count: notify.reviewers.length }),
      threadId: payload.threadId,
    });
  }
  return notices;
}

/** Keys of the `notification` event this UI translates (the server names them). */
const SERVER_NOTICES: Readonly<Record<string, { title: TranslationKey; body: TranslationKey }>> = {
  "notifications.prMergedWithChanges.title": {
    title: "notifications.prMergedWithChanges.title",
    body: "notifications.prMergedWithChanges.body",
  },
};

/** The notice of a `notification` event, when its key is known. */
export function serverNotice(t: Translate, payload: unknown): SystemNotice | undefined {
  if (!isRecord(payload) || typeof payload.titleKey !== "string") return undefined;
  const keys = SERVER_NOTICES[payload.titleKey];
  if (keys === undefined) return undefined;
  const vars: Record<string, string | number> = {};
  if (isRecord(payload.vars)) {
    for (const [name, value] of Object.entries(payload.vars)) {
      if (typeof value === "string" || typeof value === "number") vars[name] = value;
    }
  }
  return {
    title: t(keys.title, vars),
    body: t(keys.body, vars),
    threadId: typeof payload.threadId === "string" ? payload.threadId : undefined,
  };
}

export interface NotifierOptions {
  readonly t: Translate;
  /** True while the window has the focus: then nothing is shown. */
  readonly focused: () => boolean;
  readonly show: (notice: SystemNotice) => void;
  /** Title of a thread, for the body. */
  readonly threadTitle?: ((threadId: string) => string | undefined) | undefined;
}

export interface Notifier {
  /** Feed of the app (every thread). Returns the notices shown. */
  readonly handleEvent: (event: AdeEvent) => SystemNotice[];
}

export function createNotifier(options: NotifierOptions): Notifier {
  return {
    handleEvent: (event) => {
      let notices: SystemNotice[] = [];
      if (event.type === "pr.updated") {
        const payload = event.payload;
        if (
          isRecord(payload) &&
          typeof payload.threadId === "string" &&
          isRecord(payload.pr) &&
          typeof payload.pr.number === "number" &&
          isRecord(payload.notify)
        ) {
          const notify: PrNotify = {
            reasons: strings(payload.notify.reasons).filter(
              (reason): reason is "ciFailed" | "review" => reason === "ciFailed" || reason === "review",
            ),
            failedChecks: strings(payload.notify.failedChecks),
            reviewers: strings(payload.notify.reviewers),
          };
          notices = prNotices(
            options.t,
            { threadId: payload.threadId, pr: { number: payload.pr.number }, notify },
            options.threadTitle?.(payload.threadId),
          );
        }
      } else if (event.type === "notification") {
        const notice = serverNotice(options.t, event.payload);
        if (notice !== undefined) notices = [notice];
      }
      if (notices.length === 0 || options.focused()) return [];
      for (const notice of notices) options.show(notice);
      return notices;
    },
  };
}

/** True while this window has the focus (the document is visible and focused). */
export function windowFocused(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState === "visible" && document.hasFocus();
}

/** Shows a notice through the browser's Notification API, asking for the permission once. */
async function showInBrowser(notice: SystemNotice): Promise<void> {
  if (typeof Notification === "undefined") return;
  let permission = Notification.permission;
  if (permission === "default") permission = await Notification.requestPermission();
  if (permission !== "granted") return;
  new Notification(notice.title, {
    body: notice.body,
    ...(notice.threadId === undefined ? {} : { tag: notice.threadId }),
  });
}

/** Shows a notice through the Tauri notification plugin, asking for the permission once. */
async function showInTauri(notice: SystemNotice): Promise<void> {
  const plugin = await import("@tauri-apps/plugin-notification");
  let granted = await plugin.isPermissionGranted();
  if (!granted) granted = (await plugin.requestPermission()) === "granted";
  if (!granted) return;
  plugin.sendNotification({ title: notice.title, body: notice.body });
}

/** The system notifier of this environment. A notice that cannot be shown is dropped quietly. */
export function systemNotify(notice: SystemNotice): void {
  const shown = isTauri() ? showInTauri(notice) : showInBrowser(notice);
  void shown.catch(() => {
    // No permission or no notification support: the tab and the header still show it.
  });
}
