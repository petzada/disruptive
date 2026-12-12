import { closeSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

/** Days of logs kept, today included (ADR 0008). */
export const LOG_RETENTION_DAYS = 14;

const LOG_PREFIX = "ade";
const LOG_FILE_PATTERN = /^ade-(\d{4}-\d{2}-\d{2})\.log$/;

const pad = (value: number): string => String(value).padStart(2, "0");

/** Local calendar date as `AAAA-MM-DD`. */
export function formatLogDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function logFileName(date: Date): string {
  return `${LOG_PREFIX}-${formatLogDate(date)}.log`;
}

/** Oldest date kept when today is `today`: `today - (retentionDays - 1)` days. */
export function retentionCutoff(today: Date, retentionDays: number = LOG_RETENTION_DAYS): string {
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (retentionDays - 1));
  return formatLogDate(cutoff);
}

/**
 * Deletes `ade-<date>.log` files older than the retention window.
 * Other files in the directory are left alone. Returns the deleted file names.
 */
export function pruneLogs(dir: string, today: Date, retentionDays: number = LOG_RETENTION_DAYS): string[] {
  const cutoff = retentionCutoff(today, retentionDays);
  const deleted: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return deleted;
  }
  for (const name of entries) {
    const match = LOG_FILE_PATTERN.exec(name);
    const date = match?.[1];
    if (date === undefined || date >= cutoff) continue;
    try {
      rmSync(join(dir, name), { force: true });
      deleted.push(name);
    } catch {
      // A file held open by another process is retried on the next rotation.
    }
  }
  return deleted.sort();
}

export interface DailyLogFileOptions {
  readonly dir: string;
  readonly retentionDays?: number;
  /** Clock, replaceable in tests. */
  readonly now?: () => Date;
}

/**
 * Append-only JSON-lines log file, one file per local day (`ade-AAAA-MM-DD.log`).
 * Opening and every day change prune the files beyond the retention window.
 */
export class DailyLogFile {
  readonly dir: string;
  private readonly retentionDays: number;
  private readonly now: () => Date;
  private currentDate: string | undefined;
  private fd: number | undefined;

  constructor(options: DailyLogFileOptions) {
    this.dir = options.dir;
    this.retentionDays = options.retentionDays ?? LOG_RETENTION_DAYS;
    this.now = options.now ?? (() => new Date());
    mkdirSync(this.dir, { recursive: true });
    this.rotateIfNeeded(this.now());
  }

  /** Path of the file currently being written. */
  get currentPath(): string | undefined {
    return this.currentDate === undefined ? undefined : join(this.dir, `${LOG_PREFIX}-${this.currentDate}.log`);
  }

  write(line: string): void {
    this.rotateIfNeeded(this.now());
    if (this.fd === undefined) return;
    try {
      writeSync(this.fd, line.endsWith("\n") ? line : `${line}\n`);
    } catch {
      // A full disk must not take the server down: drop the line.
    }
  }

  close(): void {
    if (this.fd !== undefined) {
      try {
        closeSync(this.fd);
      } catch {}
      this.fd = undefined;
    }
  }

  private rotateIfNeeded(now: Date): void {
    const date = formatLogDate(now);
    if (date === this.currentDate && this.fd !== undefined) return;
    this.close();
    this.currentDate = date;
    pruneLogs(this.dir, now, this.retentionDays);
    try {
      mkdirSync(this.dir, { recursive: true });
      this.fd = openSync(join(this.dir, logFileName(now)), "a");
    } catch {
      this.fd = undefined;
    }
  }
}

/**
 * Replaces every occurrence of the given secrets in a serialized line.
 * Defense in depth: code must not log secrets in the first place.
 */
export function scrubSecrets(line: string, secrets: ReadonlyArray<string>): string {
  let out = line;
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) out = out.split(secret).join("[redacted]");
  }
  return out;
}

/** Effect logger that writes JSON lines into a `DailyLogFile`. */
export function makeFileLogger(file: DailyLogFile, secrets: ReadonlyArray<string>): Logger.Logger<unknown, void> {
  return Logger.make((options) => {
    file.write(scrubSecrets(Logger.formatJson.log(options), secrets));
  });
}

export interface LoggingOptions {
  readonly logDir: string;
  /** Values scrubbed from every line (the server token). */
  readonly secrets: ReadonlyArray<string>;
  /** Also log to the console (dev). */
  readonly console: boolean;
  readonly now?: () => Date;
}

/** Replaces the default loggers with the daily JSON file (and the console in dev). */
export const layerLogging = (options: LoggingOptions): Layer.Layer<never> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const file = yield* Effect.acquireRelease(
        Effect.sync(() =>
          options.now === undefined
            ? new DailyLogFile({ dir: options.logDir })
            : new DailyLogFile({ dir: options.logDir, now: options.now }),
        ),
        (file) => Effect.sync(() => file.close()),
      );
      const fileLogger = makeFileLogger(file, options.secrets);
      const loggers = options.console ? [fileLogger, Logger.consolePretty()] : [fileLogger];
      return Logger.layer(loggers, { mergeWithExisting: false });
    }),
  );
