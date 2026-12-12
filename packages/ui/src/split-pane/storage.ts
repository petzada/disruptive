/** Reads a stored pane size. Missing, invalid or blocked storage gives `undefined`. */
export function readSize(key: string | undefined): number | undefined {
  if (key === undefined || typeof localStorage === "undefined") return undefined;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Stores a pane size. Blocked storage is ignored: the size just isn't remembered. */
export function writeSize(key: string | undefined, size: number): void {
  if (key === undefined || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, String(Math.round(size)));
  } catch {
    // Storage full or blocked: nothing to do.
  }
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
