import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { type GhosttyTheme, GhosttyTerminalCore, setGhosttyScrollbackBytes } from "./ghostty/core";
import { loadGhosttyRuntime } from "./ghostty/runtime";
import { type GhosttyCellMetrics, measureGhosttyCell, renderGhosttySnapshot, terminalGridSize } from "./ghostty/renderer";

export const FONT_FAMILY = '"Cascadia Mono", Consolas, "Courier New", monospace';
export const FONT_SIZE = 14;
const PADDING = 4;

export interface ScrollPosition {
  /** First visible row, counted from the top of the scrollback. */
  readonly top: number;
  /** Last possible value of `top` (viewport at the bottom). */
  readonly max: number;
  /** Total rows (scrollback + screen). */
  readonly total: number;
  readonly viewportRows: number;
}

export interface Engine {
  readonly name: string;
  readonly info: Record<string, unknown>;
  write(data: string): void;
  /** Resolves once everything written so far was parsed. */
  flush(): Promise<void>;
  /** Draws a frame now (ghostty) or lets the engine's own frame loop do it (xterm). */
  render(): void;
  scrollToTop(): void;
  scrollBy(rows: number): void;
  position(): ScrollPosition;
  /** Text of the rows currently visible, for a correctness check. */
  visibleText(): string;
  /** Count of painted (non-background) pixels on the canvas, if readable. */
  paintedPixels(): number | null;
  /** WASM linear memory (ghostty) or JS heap in use (xterm, Chromium only). */
  memoryBytes(): Promise<number | null>;
  dispose(): void;
}

const THEME: GhosttyTheme = {
  foreground: { r: 229, g: 231, b: 235 },
  background: { r: 11, g: 11, b: 12 },
  cursor: { r: 229, g: 231, b: 235 },
};

export const GHOSTTY_DEFAULT_SCROLLBACK_BYTES = 10_000_000;

export async function createGhostty(mount: HTMLElement, scrollbackBytes = GHOSTTY_DEFAULT_SCROLLBACK_BYTES): Promise<Engine> {
  setGhosttyScrollbackBytes(scrollbackBytes);
  const canvas = document.createElement("canvas");
  mount.append(canvas);
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("canvas 2d indisponível");
  const width = mount.clientWidth;
  const height = mount.clientHeight;
  const ratio = window.devicePixelRatio || 1;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  const metrics: GhosttyCellMetrics = measureGhosttyCell(context, FONT_SIZE, FONT_FAMILY);
  const grid = terminalGridSize(width, height, metrics, PADDING);
  const loadStart = performance.now();
  const core = await GhosttyTerminalCore.create(grid.cols, grid.rows, metrics.width, metrics.height, THEME, () => {});
  const loadMs = performance.now() - loadStart;
  let forceFull = true;

  const position = (): ScrollPosition => {
    const bar = core.scrollbarState();
    const total = bar?.total ?? grid.rows;
    const len = bar?.len ?? grid.rows;
    return { top: bar?.offset ?? 0, max: Math.max(0, total - len), total, viewportRows: len };
  };

  return {
    name: "ghostty",
    info: { cols: grid.cols, rows: grid.rows, devicePixelRatio: ratio, wasmLoadMs: Math.round(loadMs), renderer: "canvas2d", scrollbackBytes },
    write: (data) => core.write(data),
    flush: async () => {},
    render: () => {
      const snapshot = core.snapshot();
      renderGhosttySnapshot({
        context,
        snapshot,
        metrics,
        fontSize: FONT_SIZE,
        fontFamily: FONT_FAMILY,
        padding: PADDING,
        forceFull,
        cursorOn: true,
      });
      forceFull = false;
    },
    scrollToTop: () => core.scroll(-10_000_000),
    scrollBy: (rows) => core.scroll(rows),
    position,
    visibleText: () => core.snapshot().rowData.map((row) => row.text).join("\n"),
    paintedPixels: () => {
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let painted = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs((data[i] ?? 0) - THEME.background.r) > 24 || Math.abs((data[i + 1] ?? 0) - THEME.background.g) > 24) painted++;
      }
      return painted;
    },
    memoryBytes: async () => (await loadGhosttyRuntime()).memory.buffer.byteLength,
    dispose: () => {
      core.dispose();
      canvas.remove();
    },
  };
}

export async function createXterm(mount: HTMLElement): Promise<Engine> {
  const term = new Terminal({
    fontFamily: FONT_FAMILY,
    fontSize: FONT_SIZE,
    scrollback: 100_000,
    allowProposedApi: true,
    theme: { background: "#0b0b0c", foreground: "#e5e7eb" },
  });
  term.open(mount);
  let renderer = "dom";
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      renderer = "webgl-lost";
    });
    term.loadAddon(webgl);
    renderer = "webgl";
  } catch (error) {
    renderer = `dom (webgl falhou: ${String(error)})`;
  }
  // Fit by hand (no fit addon): same box as the ghostty canvas.
  const core = (term as unknown as { _core: { _renderService: { dimensions: { css: { cell: { width: number; height: number } } } } } })._core;
  const cell = core._renderService.dimensions.css.cell;
  const cols = Math.max(1, Math.floor((mount.clientWidth - PADDING * 2) / cell.width));
  const rows = Math.max(1, Math.floor((mount.clientHeight - PADDING * 2) / cell.height));
  term.resize(cols, rows);
  let pending: Promise<void> = Promise.resolve();
  return {
    name: "xterm",
    info: { cols, rows, devicePixelRatio: window.devicePixelRatio, renderer, version: "6.0.0" },
    write: (data) => {
      pending = new Promise((resolve) => term.write(data, resolve));
    },
    flush: () => pending,
    render: () => {},
    scrollToTop: () => term.scrollToTop(),
    scrollBy: (rows) => term.scrollLines(rows),
    position: () => {
      const buffer = term.buffer.active;
      return { top: buffer.viewportY, max: buffer.baseY, total: buffer.length, viewportRows: term.rows };
    },
    visibleText: () => {
      const buffer = term.buffer.active;
      const lines: string[] = [];
      for (let y = buffer.viewportY; y < buffer.viewportY + term.rows; y++) lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
      return lines.join("\n");
    },
    paintedPixels: () => null,
    memoryBytes: async () => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null,
    dispose: () => {
      term.dispose();
      mount.replaceChildren();
    },
  };
}
