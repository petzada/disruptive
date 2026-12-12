export interface FrameStats {
  readonly frames: number;
  readonly durationMs: number;
  readonly avgFps: number;
  /** 1000 / p95 frame interval: the fps you get on the slow 5% of frames. */
  readonly p5Fps: number;
  readonly p50IntervalMs: number;
  readonly p95IntervalMs: number;
  readonly maxIntervalMs: number;
  readonly framesOver50ms: number;
  /** Index of the slowest frame (0 = first frame of the run). */
  readonly maxIntervalIndex: number;
  /** Main-thread work we did inside the frame callback (ghostty only; xterm renders itself). */
  readonly workP50Ms?: number;
  readonly workP95Ms?: number;
  readonly workMaxMs?: number;
  readonly workMaxIndex?: number;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

const round = (value: number) => Math.round(value * 100) / 100;

export function summarize(intervals: readonly number[], work?: readonly number[]): FrameStats {
  const sorted = [...intervals].sort((a, b) => a - b);
  const durationMs = intervals.reduce((sum, value) => sum + value, 0);
  const p95 = percentile(sorted, 95);
  const stats: FrameStats = {
    frames: intervals.length,
    durationMs: round(durationMs),
    avgFps: round(durationMs > 0 ? (intervals.length * 1000) / durationMs : 0),
    p5Fps: round(p95 > 0 ? 1000 / p95 : 0),
    p50IntervalMs: round(percentile(sorted, 50)),
    p95IntervalMs: round(p95),
    maxIntervalMs: round(sorted.at(-1) ?? 0),
    framesOver50ms: intervals.filter((value) => value > 50).length,
    maxIntervalIndex: intervals.indexOf(sorted.at(-1) ?? -1),
  };
  if (!work || work.length === 0) return stats;
  const w = [...work].sort((a, b) => a - b);
  return {
    ...stats,
    workP50Ms: round(percentile(w, 50)),
    workP95Ms: round(percentile(w, 95)),
    workMaxMs: round(w.at(-1) ?? 0),
    workMaxIndex: work.indexOf(w.at(-1) ?? -1),
  };
}

export function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

/**
 * Calls `step` once per animation frame until it returns false, and records the
 * interval between frames plus the time spent inside `step`.
 */
export async function runFrames(step: (frame: number) => boolean): Promise<FrameStats> {
  const intervals: number[] = [];
  const work: number[] = [];
  let last = await nextFrame();
  for (let frame = 0; ; frame++) {
    const start = performance.now();
    const more = step(frame);
    work.push(performance.now() - start);
    const now = await nextFrame();
    intervals.push(now - last);
    last = now;
    if (!more) break;
  }
  return summarize(intervals, work);
}
