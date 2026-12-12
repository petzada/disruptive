import type { JSX } from "@solidjs/web";
import { createStore } from "solid-js";

/** neutral: confirms what you did. danger: only when an undo failed. Never for system errors. */
export type ToastTone = "neutral" | "danger";

export interface ToastAction {
  readonly label: string;
  /** May return a promise: the button loads until it settles. Resolving closes the toast. */
  readonly onAction: () => unknown;
}

export interface ToastOptions {
  readonly message: JSX.Element;
  /** Usually "Desfazer". Shows the countdown inside the button ("Desfazer · 8s"). */
  readonly action?: ToastAction | undefined;
  /** A second, quieter action ("Ver log"). */
  readonly secondary?: ToastAction | undefined;
  readonly tone?: ToastTone | undefined;
  /** Shows the close (X) button. Danger toasts always have it and don't time out. */
  readonly dismissible?: boolean | undefined;
  /** In ms. Default: 4000 with no action, 8000 with one; danger toasts stay until closed. */
  readonly duration?: number | undefined;
}

export interface ToastState {
  readonly id: number;
  readonly message: JSX.Element;
  readonly action: ToastAction | undefined;
  readonly secondary: ToastAction | undefined;
  readonly tone: ToastTone;
  readonly dismissible: boolean;
  /** ms left; Infinity when it doesn't time out. */
  readonly remaining: number;
  /** Hover or focus pauses the countdown. */
  readonly paused: boolean;
  /** The action is running. */
  readonly busy: boolean;
  /** Fading out before removal. */
  readonly leaving: boolean;
}

export interface Toaster {
  readonly toasts: readonly ToastState[];
  show(options: ToastOptions): number;
  update(id: number, options: Partial<ToastOptions>): void;
  dismiss(id: number): void;
  pause(id: number): void;
  resume(id: number): void;
  run(id: number, which: "action" | "secondary"): Promise<void>;
  clear(): void;
}

/** At most 3 on screen; the oldest leaves first. */
export const MAX_TOASTS = 3;
const TICK_MS = 250;
const LEAVE_MS = 200;

type MutableToast = { -readonly [K in keyof ToastState]: ToastState[K] };

function durationOf(options: ToastOptions): number {
  if (options.duration !== undefined) return options.duration;
  if (options.tone === "danger") return Number.POSITIVE_INFINITY;
  return options.action === undefined ? 4000 : 8000;
}

/**
 * Toast queue: show, update and dismiss toasts; counts down while not hovered or focused.
 * Call from event handlers (not while rendering). Render it with `<Toaster>`.
 */
export function createToaster(): Toaster {
  const [state, setState] = createStore<{ list: MutableToast[] }>({ list: [] });
  let nextId = 1;
  let timer: ReturnType<typeof setInterval> | undefined;
  let last = 0;

  const edit = (id: number, change: (toast: MutableToast) => void): void => {
    setState((draft) => {
      const toast = draft.list.find((item) => item.id === id);
      if (toast !== undefined) change(toast);
    });
  };

  const remove = (id: number): void => {
    setState((draft) => {
      draft.list = draft.list.filter((item) => item.id !== id);
    });
  };

  const dismiss = (id: number): void => {
    edit(id, (toast) => {
      toast.leaving = true;
    });
    setTimeout(() => remove(id), LEAVE_MS);
  };

  const tick = (): void => {
    const now = Date.now();
    const elapsed = now - last;
    last = now;
    const expired: number[] = [];
    setState((draft) => {
      for (const toast of draft.list) {
        if (toast.paused || toast.busy || toast.leaving || !Number.isFinite(toast.remaining)) continue;
        toast.remaining = Math.max(0, toast.remaining - elapsed);
        if (toast.remaining === 0) expired.push(toast.id);
      }
    });
    for (const id of expired) dismiss(id);
    if (state.list.length === 0 && expired.length === 0) stop();
  };

  const start = (): void => {
    if (timer !== undefined) return;
    last = Date.now();
    timer = setInterval(tick, TICK_MS);
  };

  const stop = (): void => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  };

  return {
    get toasts() {
      return state.list;
    },
    show(options) {
      const id = nextId++;
      const tone = options.tone ?? "neutral";
      const toast: MutableToast = {
        id,
        message: options.message,
        action: options.action,
        secondary: options.secondary,
        tone,
        dismissible: options.dismissible ?? tone === "danger",
        remaining: durationOf(options),
        paused: false,
        busy: false,
        leaving: false,
      };
      setState((draft) => {
        const visible = draft.list.filter((item) => !item.leaving);
        const overflow = visible.length - (MAX_TOASTS - 1);
        const drop = new Set(visible.slice(0, Math.max(0, overflow)).map((item) => item.id));
        draft.list = [...draft.list.filter((item) => !drop.has(item.id)), toast];
      });
      start();
      return id;
    },
    update(id, options) {
      edit(id, (toast) => {
        if ("message" in options) toast.message = options.message;
        if ("action" in options) toast.action = options.action;
        if ("secondary" in options) toast.secondary = options.secondary;
        if (options.tone !== undefined) toast.tone = options.tone;
        if (options.dismissible !== undefined) toast.dismissible = options.dismissible;
        if (options.tone === "danger" && options.dismissible === undefined) toast.dismissible = true;
        if (options.duration !== undefined || options.tone !== undefined || "action" in options) {
          toast.remaining = durationOf({ ...options, message: null, tone: toast.tone, action: toast.action });
        }
        toast.busy = false;
      });
    },
    dismiss,
    pause(id) {
      edit(id, (toast) => {
        toast.paused = true;
      });
    },
    resume(id) {
      edit(id, (toast) => {
        toast.paused = false;
      });
    },
    async run(id, which) {
      const toast = state.list.find((item) => item.id === id);
      const action = which === "action" ? toast?.action : toast?.secondary;
      if (toast === undefined || action === undefined || toast.busy) return;
      edit(id, (draft) => {
        draft.busy = true;
      });
      try {
        await action.onAction();
        const current = state.list.find((item) => item.id === id);
        // The action may have turned the toast into an error (update): then it stays.
        if (current?.busy === true) dismiss(id);
      } catch {
        edit(id, (draft) => {
          draft.busy = false;
        });
      }
    },
    clear() {
      setState((draft) => {
        draft.list = [];
      });
      stop();
    },
  };
}
