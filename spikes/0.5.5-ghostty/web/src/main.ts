import { chunkLines, LINE_COUNT, makeLines } from "./content";
import { createGhostty, createXterm, type Engine, GHOSTTY_DEFAULT_SCROLLBACK_BYTES } from "./engines";
import { type FrameStats, nextFrame, runFrames } from "./frames";

type Factory = (mount: HTMLElement) => Promise<Engine>;

interface LongTasks {
  count: number;
  maxMs: number;
  totalMs: number;
}

const status = document.getElementById("status") as HTMLElement;
const mount = document.getElementById("term") as HTMLElement;
type TauriGlobal = { core: { invoke: (cmd: string, args: unknown) => Promise<unknown> } };
const tauri = (window as unknown as { __TAURI__?: TauriGlobal }).__TAURI__;
const log = (message: string) => {
  status.textContent = message;
  console.log(message);
  void tauri?.core.invoke("progress", { message });
};

let longTasks: LongTasks = { count: 0, maxMs: 0, totalMs: 0 };
try {
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      longTasks.count += 1;
      longTasks.totalMs += entry.duration;
      longTasks.maxMs = Math.max(longTasks.maxMs, entry.duration);
    }
  }).observe({ type: "longtask", buffered: false });
} catch {
  // longtask not supported: fields stay at zero.
}
function resetLongTasks(): LongTasks {
  const previous = longTasks;
  longTasks = { count: 0, maxMs: 0, totalMs: 0 };
  return { count: previous.count, maxMs: Math.round(previous.maxMs), totalMs: Math.round(previous.totalMs) };
}

const LINES = makeLines(LINE_COUNT);
const STREAM_LINES_PER_FRAME = 100;
const SLOW_SCROLL_ROWS = 10;
/** Big enough to keep all 10k lines (plus their soft wraps) in ghostty's scrollback. */
const GHOSTTY_BENCH_SCROLLBACK_BYTES = 64_000_000;

async function settle(): Promise<void> {
  await nextFrame();
  await nextFrame();
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function scrollPass(engine: Engine, rowsPerFrame: (viewportRows: number) => number): Promise<FrameStats & { rowsPerFrame: number; startTop: number; endTop: number; max: number }> {
  engine.scrollToTop();
  engine.render();
  await settle();
  const start = engine.position();
  const step = rowsPerFrame(start.viewportRows);
  const stats = await runFrames(() => {
    engine.scrollBy(step);
    engine.render();
    const pos = engine.position();
    return pos.top < pos.max;
  });
  const end = engine.position();
  return { ...stats, rowsPerFrame: step, startTop: start.top, endTop: end.top, max: end.max };
}

async function benchEngine(name: string, factory: Factory): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = { engine: name };
  try {
    // 1) Streaming: 10k lines arriving 100 per frame, like a busy build log.
    log(`${name}: streaming de ${LINE_COUNT} linhas…`);
    let engine = await factory(mount);
    result.info = engine.info;
    engine.render();
    await settle();
    resetLongTasks();
    const chunks = chunkLines(LINES, STREAM_LINES_PER_FRAME);
    const streamStart = performance.now();
    result.stream = await runFrames((frame) => {
      const chunk = chunks[frame];
      if (chunk) engine.write(chunk);
      engine.render();
      return frame + 1 < chunks.length;
    });
    await engine.flush();
    engine.render();
    await nextFrame();
    result.streamTotalMs = Math.round(performance.now() - streamStart);
    result.streamLongTasks = resetLongTasks();
    engine.dispose();

    // 2) Bulk: the whole 10k lines in one write (replaying a scrollback), time to first paint.
    log(`${name}: escrita de uma vez…`);
    engine = await factory(mount);
    engine.render();
    await settle();
    resetLongTasks();
    const all = `${LINES.join("\r\n")}\r\n`;
    result.bytes = new TextEncoder().encode(all).length;
    const bulkStart = performance.now();
    engine.write(all);
    await engine.flush();
    const parsedAt = performance.now();
    engine.render();
    await nextFrame();
    const paintedAt = performance.now();
    result.bulkWriteMs = Math.round(parsedAt - bulkStart);
    result.bulkFirstPaintMs = Math.round(paintedAt - bulkStart);
    await settle();
    result.bulkLongTasks = resetLongTasks();
    const bottom = engine.position();
    result.buffer = { totalRows: bottom.total, viewportRows: bottom.viewportRows };
    const bottomText = engine.visibleText();
    result.lastLineVisible = bottomText.includes(`requisição ${LINE_COUNT} concluída`);
    result.paintedPixels = engine.paintedPixels();
    result.memoryBytesAfterBulk = await engine.memoryBytes();

    // 3) Scroll, top to bottom, 10 rows per frame (fast wheel).
    log(`${name}: scroll de ${SLOW_SCROLL_ROWS} linhas por frame…`);
    resetLongTasks();
    result.scroll10 = await scrollPass(engine, () => SLOW_SCROLL_ROWS);
    result.scroll10LongTasks = resetLongTasks();

    // 4) Scroll, one page per frame (dragging the scrollbar; every row changes every frame).
    log(`${name}: scroll de uma página por frame…`);
    result.scrollPage = await scrollPass(engine, (rows) => rows);
    result.scrollPageLongTasks = resetLongTasks();

    engine.scrollToTop();
    engine.render();
    await settle();
    result.firstLineVisible = engine.visibleText().includes("[00001]");
    engine.dispose();
  } catch (error) {
    log(`${name}: erro ${String(error)}`);
    result.error = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  }
  return result;
}

/** How many rows each ghostty scrollback limit keeps after the 10k-line write. */
async function probeScrollback(bytes: number): Promise<Record<string, unknown>> {
  const engine = await createGhostty(mount, bytes);
  engine.write(`${LINES.join("\r\n")}\r\n`);
  engine.render();
  const pos = engine.position();
  engine.scrollToTop();
  const firstLineKept = engine.visibleText().includes("[00001]");
  engine.dispose();
  return { scrollbackBytes: bytes, totalRows: pos.total, firstLineKept };
}

async function report(payload: unknown): Promise<void> {
  const json = JSON.stringify(payload, null, 2);
  const pre = document.createElement("pre");
  pre.id = "result";
  pre.textContent = json;
  pre.style.display = "none";
  document.body.append(pre);
  console.log(`RESULT ${JSON.stringify(payload)}`);
  if (tauri) await tauri.core.invoke("report", { json });
}

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const only = params.get("engine");
  await document.fonts.ready;
  // The WebView2 window can start at DPR 1 and move to the monitor's scale a moment
  // later; wait for it so both engines render at the same backing resolution.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const engines: Array<[string, Factory]> = [
    ["ghostty", (el) => createGhostty(el, GHOSTTY_BENCH_SCROLLBACK_BYTES)],
    ["xterm-webgl", createXterm],
  ];
  const results: unknown[] = [];
  const scrollbackProbe = [];
  if (!only || only === "ghostty") {
    for (const bytes of [GHOSTTY_DEFAULT_SCROLLBACK_BYTES, GHOSTTY_BENCH_SCROLLBACK_BYTES]) scrollbackProbe.push(await probeScrollback(bytes));
  }
  for (const [name, factory] of engines) {
    if (only && only !== name) continue;
    results.push(await benchEngine(name, factory));
  }
  const uaData = (navigator as unknown as { userAgentData?: { getHighEntropyValues: (hints: string[]) => Promise<unknown> } }).userAgentData;
  const payload = {
    userAgent: navigator.userAgent,
    uaFullVersion: uaData ? await uaData.getHighEntropyValues(["fullVersionList", "platformVersion"]) : null,
    screen: { width: screen.width, height: screen.height, devicePixelRatio: window.devicePixelRatio },
    lines: LINE_COUNT,
    scrollbackProbe,
    results,
  };
  log("pronto");
  await report(payload);
}

void main();
