/**
 * Automatic update of the desktop app (spec m1/08 §Atualização): checks on open (after a short delay)
 * and every 6 h, downloads a new version in the background and offers "Atualizar e reiniciar". With
 * turns running, the restart waits for them to finish.
 *
 * Plain TypeScript, no Solid: the Tauri plugin sits behind `UpdaterPort`, so tests drive it with a fake.
 * Without the updater public key in the build (today: the owner has not created it yet), `enabled()`
 * is false and the state is `unavailable` ("indisponível nesta build"), quietly, without errors.
 */

/** Download events of `@tauri-apps/plugin-updater`. */
export type UpdateDownloadEvent =
  | { readonly event: "Started"; readonly data: { readonly contentLength?: number | undefined } }
  | { readonly event: "Progress"; readonly data: { readonly chunkLength: number } }
  | { readonly event: "Finished" };

/** One update announced by the server (the plugin's `Update`). */
export interface UpdateHandle {
  readonly version: string;
  readonly currentVersion: string;
  readonly date?: string | undefined;
  /** Release notes: external text, shown only as plain text. */
  readonly body?: string | undefined;
  download(onEvent?: (event: UpdateDownloadEvent) => void): Promise<void>;
  /** On Windows, launches the installer, which closes the app and opens it again. */
  install(): Promise<void>;
  close(): Promise<void>;
}

export interface UpdaterPort {
  /** Whether this build can update itself (it has the updater public key). */
  enabled(): Promise<boolean>;
  /** `null` when the app is up to date. */
  check(): Promise<UpdateHandle | null>;
}

export type UpdaterErrorStep = "check" | "download" | "install";

export type UpdaterState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | { readonly kind: "upToDate"; readonly checkedAt: number }
  | { readonly kind: "available"; readonly version: string; readonly notes: string | undefined }
  | {
      readonly kind: "downloading";
      readonly version: string;
      readonly notes: string | undefined;
      readonly downloaded: number;
      /** Undefined when the server does not say the size. */
      readonly total: number | undefined;
    }
  | { readonly kind: "ready"; readonly version: string; readonly notes: string | undefined }
  | { readonly kind: "waiting"; readonly version: string; readonly running: number }
  | { readonly kind: "installing"; readonly version: string }
  | { readonly kind: "error"; readonly step: UpdaterErrorStep; readonly message: string }
  | { readonly kind: "unavailable"; readonly reason: "noKey" | "browser" };

export type UpdaterKind = UpdaterState["kind"];

export interface UpdaterTimers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
  setInterval(run: () => void, ms: number): unknown;
  clearInterval(id: unknown): void;
}

export interface UpdaterOptions {
  /** Delay of the first check after the app opens. */
  readonly initialDelayMs?: number;
  /** Between automatic checks. */
  readonly intervalMs?: number;
  readonly timers?: UpdaterTimers;
  readonly now?: () => number;
}

export interface UpdaterController {
  readonly state: () => UpdaterState;
  subscribe(listener: (state: UpdaterState) => void): () => void;
  /** Checks now (the "Procurar atualizações" button and the timers). Ignored while busy. */
  check(): Promise<void>;
  /** "Atualizar e reiniciar": installs now, or waits for the running turns to finish. */
  restart(): Promise<void>;
  /** How many turns are running now. When waiting and it drops to 0, the install starts. */
  setRunningTurns(count: number): void;
  /** Starts the timers (first check after `initialDelayMs`, then every `intervalMs`). */
  start(): void;
  stop(): void;
}

export const UPDATER_INITIAL_DELAY_MS = 15_000;
export const UPDATER_INTERVAL_MS = 6 * 60 * 60 * 1000;

const BUSY: ReadonlySet<UpdaterKind> = new Set(["checking", "downloading", "waiting", "installing"]);
/** An update already downloaded stays: checking again would only download it a second time. */
const HOLD: ReadonlySet<UpdaterKind> = new Set(["ready", "unavailable"]);

const defaultTimers: UpdaterTimers = {
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>),
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (id) => globalThis.clearInterval(id as ReturnType<typeof globalThis.setInterval>),
};

/** A short, single-line message for the UI (the plugin's errors are strings or `Error`s). */
export function updaterErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const line = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * The controller. Without a port (outside the desktop app) it stays `unavailable` with reason
 * `browser`: the update comes with the desktop app.
 */
export function createUpdater(port: UpdaterPort | undefined, options: UpdaterOptions = {}): UpdaterController {
  const timers = options.timers ?? defaultTimers;
  const now = options.now ?? Date.now;
  const listeners = new Set<(state: UpdaterState) => void>();
  let state: UpdaterState = port === undefined ? { kind: "unavailable", reason: "browser" } : { kind: "idle" };
  let pending: UpdateHandle | undefined;
  let running = 0;
  let firstTimer: unknown;
  let intervalTimer: unknown;

  const set = (next: UpdaterState) => {
    state = next;
    for (const listener of listeners) listener(next);
  };

  const release = async () => {
    const handle = pending;
    pending = undefined;
    if (handle !== undefined) await handle.close().catch(() => undefined);
  };

  const download = async (handle: UpdateHandle) => {
    const notes = handle.body?.trim() === "" ? undefined : handle.body;
    let downloaded = 0;
    let total: number | undefined;
    set({ kind: "downloading", version: handle.version, notes, downloaded, total });
    try {
      await handle.download((event) => {
        if (event.event === "Started") total = event.data.contentLength;
        else if (event.event === "Progress") downloaded += event.data.chunkLength;
        else downloaded = total ?? downloaded;
        set({ kind: "downloading", version: handle.version, notes, downloaded, total });
      });
    } catch (error) {
      await release();
      set({ kind: "error", step: "download", message: updaterErrorMessage(error) });
      return;
    }
    set({ kind: "ready", version: handle.version, notes });
  };

  const install = async (version: string) => {
    const handle = pending;
    if (handle === undefined) return;
    set({ kind: "installing", version });
    try {
      // On Windows this does not come back: the installer closes the app and reopens it.
      await handle.install();
    } catch (error) {
      await release();
      set({ kind: "error", step: "install", message: updaterErrorMessage(error) });
    }
  };

  const check = async () => {
    if (port === undefined || BUSY.has(state.kind) || HOLD.has(state.kind)) return;
    set({ kind: "checking" });
    let enabled: boolean;
    try {
      enabled = await port.enabled();
    } catch {
      enabled = false;
    }
    if (!enabled) {
      set({ kind: "unavailable", reason: "noKey" });
      return;
    }
    let handle: UpdateHandle | null;
    try {
      handle = await port.check();
    } catch (error) {
      set({ kind: "error", step: "check", message: updaterErrorMessage(error) });
      return;
    }
    if (handle === null) {
      set({ kind: "upToDate", checkedAt: now() });
      return;
    }
    await release();
    pending = handle;
    set({ kind: "available", version: handle.version, notes: handle.body });
    await download(handle);
  };

  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check,
    async restart() {
      if (state.kind !== "ready") return;
      if (running > 0) {
        set({ kind: "waiting", version: state.version, running });
        return;
      }
      await install(state.version);
    },
    setRunningTurns(count) {
      running = Math.max(0, count);
      if (state.kind !== "waiting") return;
      if (running > 0) set({ kind: "waiting", version: state.version, running });
      else void install(state.version);
    },
    start() {
      if (port === undefined || firstTimer !== undefined) return;
      firstTimer = timers.setTimeout(() => void check(), options.initialDelayMs ?? UPDATER_INITIAL_DELAY_MS);
      intervalTimer = timers.setInterval(() => void check(), options.intervalMs ?? UPDATER_INTERVAL_MS);
    },
    stop() {
      if (firstTimer !== undefined) timers.clearTimeout(firstTimer);
      if (intervalTimer !== undefined) timers.clearInterval(intervalTimer);
      firstTimer = undefined;
      intervalTimer = undefined;
    },
  };
}
