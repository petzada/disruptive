/**
 * Desired state of each bot (run or stopped), kept on the machine entry's own volume so that it survives a crash of
 * the entry. Credentials never go here: only bot ids and a flag. After a restart the supervisor resumes every bot that
 * should run, even one whose runner already exited because its credential was lost, and never brings back a bot that
 * was stopped on purpose. Written before acting (temporary file and rename), so a crash never leaves it behind the
 * containers. A record that exists but cannot be read or parsed is never replaced: the entry stops with a diagnostic
 * and the owner fixes or removes the file.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface DesiredState {
  /** Bots with a recorded wish: true to run, false stopped on purpose. Throws when the record cannot be read. */
  load(): Map<string, boolean>;
  /** Replaces the record. Throws when it cannot be written. */
  save(desired: ReadonlyMap<string, boolean>): void;
}

export class DesiredStateError extends Error {
  override name = "DesiredStateError";
}

export function parseDesired(raw: string): Map<string, boolean> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Never echo the content: the diagnostic says what, not the bytes.
    throw new DesiredStateError("estado desejado corrompido");
  }
  const bots = (value as { v?: unknown; bots?: unknown } | null)?.bots;
  if ((value as { v?: unknown } | null)?.v !== 1 || typeof bots !== "object" || bots === null || Array.isArray(bots))
    throw new DesiredStateError("estado desejado fora do formato");
  const out = new Map<string, boolean>();
  for (const [botId, run] of Object.entries(bots)) {
    if (!UUID.test(botId) || typeof run !== "boolean") throw new DesiredStateError("estado desejado fora do formato");
    out.set(botId, run);
  }
  return out;
}

export function serializeDesired(desired: ReadonlyMap<string, boolean>): string {
  return JSON.stringify({ v: 1, bots: Object.fromEntries([...desired].sort(([a], [b]) => a.localeCompare(b))) });
}

export function fileDesiredState(path: string): DesiredState {
  return {
    load() {
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return new Map();
        throw new DesiredStateError("estado desejado ilegível");
      }
      return parseDesired(raw);
    },
    save(desired) {
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const temp = `${path}.tmp`;
        writeFileSync(temp, serializeDesired(desired), { mode: 0o600 });
        renameSync(temp, path);
      } catch {
        throw new DesiredStateError("estado desejado não gravado");
      }
    },
  };
}

/** In memory: a "volume" that survives a new supervisor in tests. */
export function memoryDesiredState(initial: ReadonlyMap<string, boolean> = new Map()): DesiredState & {
  readonly saved: Map<string, boolean>;
  failSave: boolean;
} {
  const state = {
    saved: new Map(initial),
    failSave: false,
    load: () => new Map(state.saved),
    save(desired: ReadonlyMap<string, boolean>) {
      if (state.failSave) throw new DesiredStateError("estado desejado não gravado");
      state.saved.clear();
      for (const [botId, run] of desired) state.saved.set(botId, run);
    },
  };
  return state;
}
