/**
 * Shell layout: which panels are open, and the keys where `SplitPane` keeps their sizes.
 * Pure logic (no Solid): the shell keeps it in a store and saves it on every change.
 */
import { type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "./storage.ts";

export const panels = ["sidebar", "right", "bottom"] as const;
export type Panel = (typeof panels)[number];

export type PanelsOpen = Readonly<Record<Panel, boolean>>;

/** Screen 01: sidebar and right panel open; the bottom panel (terminal, ADR 0003) starts closed. */
export const DEFAULT_PANELS_OPEN: PanelsOpen = { sidebar: true, right: true, bottom: false };

export const LAYOUT_STORAGE_KEY = `${STORAGE_PREFIX}layout.open`;

/** Size of each panel, in px, read and written by `SplitPane` itself (`storageKey`). */
export const PANEL_SIZE_KEYS: Readonly<Record<Panel, string>> = {
  sidebar: `${STORAGE_PREFIX}layout.size.sidebar`,
  right: `${STORAGE_PREFIX}layout.size.right`,
  bottom: `${STORAGE_PREFIX}layout.size.bottom`,
};

/** Default size and limits of each panel (tokens --layout-sidebar and --layout-panel*). */
export const PANEL_SIZES: Readonly<
  Record<Panel, { readonly size: number; readonly min: number; readonly max: number }>
> = {
  sidebar: { size: 264, min: 200, max: 400 },
  right: { size: 380, min: 320, max: 560 },
  bottom: { size: 240, min: 120, max: 560 },
};

/** Stored state, falling back to the default for each missing or invalid panel. */
export function loadPanelsOpen(store: KeyValueStore | undefined): PanelsOpen {
  const raw = readString(store, LAYOUT_STORAGE_KEY);
  if (raw === undefined) return DEFAULT_PANELS_OPEN;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_PANELS_OPEN;
  }
  if (typeof parsed !== "object" || parsed === null) return DEFAULT_PANELS_OPEN;
  const record = parsed as Record<string, unknown>;
  const pick = (panel: Panel): boolean => {
    const value = record[panel];
    return typeof value === "boolean" ? value : DEFAULT_PANELS_OPEN[panel];
  };
  return { sidebar: pick("sidebar"), right: pick("right"), bottom: pick("bottom") };
}

export function savePanelsOpen(store: KeyValueStore | undefined, open: PanelsOpen): void {
  writeString(
    store,
    LAYOUT_STORAGE_KEY,
    JSON.stringify({ sidebar: open.sidebar, right: open.right, bottom: open.bottom }),
  );
}

/** Keyboard shortcuts of the shell (screen 13): Ctrl+B sidebar, Ctrl+J bottom panel, Ctrl+Alt+B right panel. */
export function panelForShortcut(event: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}): Panel | undefined {
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey) return undefined;
  const key = event.key.toLowerCase();
  if (key === "b") return event.altKey ? "right" : "sidebar";
  if (key === "j" && !event.altKey) return "bottom";
  return undefined;
}
