/**
 * The runner's memory of its CLI sessions, on the bot's own volume (it outlives the container instance). For each
 * server session (`sessionId`, one per bot, project and conversation on the server) it keeps:
 *
 * - the project it belongs to: a session is never used for another project, and a CLI session already bound to one
 *   project is never resumed for another (spec M2-04: "Trocar projeto nunca reaproveita histórico");
 * - the CLI session behind it and whether the CLI already created it (then the next turn resumes it);
 * - the owner messages the CLI already read, by `messageId`: a message the server hands again after a runner restart
 *   is not written twice into the CLI's history.
 *
 * Writes are atomic (temporary file and rename) and the file is 0600. A missing or unreadable file starts empty: the
 * server still holds the resume id, and the CLI's own history is the source of the conversation.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const JOURNAL_SESSIONS_KEPT = 500;
export const JOURNAL_MESSAGES_KEPT = 200;

interface Entry {
  projectId: string;
  cliSession: string;
  created: boolean;
  delivered: string[];
  usedAt: number;
}

export type Binding =
  | { readonly ok: true; readonly cliSession: string; readonly resume: boolean }
  | { readonly ok: false; readonly code: "project_mismatch" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parse(text: string): Map<string, Entry> {
  const out = new Map<string, Entry>();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return out;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!UUID.test(id) || typeof value !== "object" || value === null) continue;
    const e = value as Record<string, unknown>;
    if (typeof e.projectId !== "string" || !UUID.test(e.projectId)) continue;
    if (typeof e.cliSession !== "string" || e.cliSession.length === 0 || e.cliSession.length > 200) continue;
    out.set(id, {
      projectId: e.projectId,
      cliSession: e.cliSession,
      created: e.created === true,
      delivered: Array.isArray(e.delivered)
        ? e.delivered.filter((m): m is string => typeof m === "string").slice(-JOURNAL_MESSAGES_KEPT)
        : [],
      usedAt: typeof e.usedAt === "number" ? e.usedAt : 0,
    });
  }
  return out;
}

export class SessionJournal {
  private readonly entries: Map<string, Entry>;

  constructor(
    private readonly file: string | undefined,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = () => crypto.randomUUID(),
  ) {
    let text = "";
    if (file) {
      try {
        text = readFileSync(file, "utf8");
      } catch {
        // first start or unreadable: start empty
      }
    }
    this.entries = parse(text);
  }

  /** A journal kept in memory only (tests). */
  static inMemory(now?: () => number, newId?: () => string): SessionJournal {
    return new SessionJournal(undefined, now, newId);
  }

  /**
   * Binds a turn of `sessionId` in `projectId` to a CLI session. `resumeId` (the server's) wins when it is not bound
   * to another project; without it, a CLI session already created is resumed, otherwise a new one is made.
   */
  bind(sessionId: string, projectId: string, resumeId?: string): Binding {
    const key = sessionId.toLowerCase();
    const project = projectId.toLowerCase();
    const entry = this.entries.get(key);
    if (entry && entry.projectId !== project) return { ok: false, code: "project_mismatch" };
    if (resumeId !== undefined) {
      for (const [other, e] of this.entries)
        if (other !== key && e.cliSession === resumeId && e.projectId !== project)
          return { ok: false, code: "project_mismatch" };
    }
    let next: Entry;
    if (entry) {
      if (resumeId === undefined) next = entry;
      else if (resumeId === entry.cliSession) next = { ...entry, created: true };
      else next = { ...entry, cliSession: resumeId, created: true, delivered: [] };
    } else {
      next =
        resumeId !== undefined
          ? { projectId: project, cliSession: resumeId, created: true, delivered: [], usedAt: 0 }
          : { projectId: project, cliSession: this.newId(), created: false, delivered: [], usedAt: 0 };
    }
    next.usedAt = this.now();
    this.entries.set(key, next);
    this.save();
    return { ok: true, cliSession: next.cliSession, resume: next.created };
  }

  /** The CLI created (or confirmed) the session: the next turn resumes it. */
  markCreated(sessionId: string, cliSession: string): void {
    const entry = this.entries.get(sessionId.toLowerCase());
    if (!entry || (entry.created && entry.cliSession === cliSession)) return;
    entry.cliSession = cliSession;
    entry.created = true;
    this.save();
  }

  delivered(sessionId: string, messageId: string): boolean {
    return this.entries.get(sessionId.toLowerCase())?.delivered.includes(messageId.toLowerCase()) ?? false;
  }

  /** The CLI read the message: it is in the session's history now. */
  markDelivered(sessionId: string, messageId: string): void {
    const entry = this.entries.get(sessionId.toLowerCase());
    const id = messageId.toLowerCase();
    if (!entry || entry.delivered.includes(id)) return;
    entry.delivered.push(id);
    if (entry.delivered.length > JOURNAL_MESSAGES_KEPT)
      entry.delivered.splice(0, entry.delivered.length - JOURNAL_MESSAGES_KEPT);
    this.save();
  }

  /** The CLI cannot resume the session: the next turn starts a new one (same project). */
  reset(sessionId: string): void {
    const entry = this.entries.get(sessionId.toLowerCase());
    if (!entry) return;
    entry.cliSession = this.newId();
    entry.created = false;
    entry.delivered = [];
    this.save();
  }

  projectOf(sessionId: string): string | undefined {
    return this.entries.get(sessionId.toLowerCase())?.projectId;
  }

  private save(): void {
    if (this.entries.size > JOURNAL_SESSIONS_KEPT) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt);
      for (const [id] of oldest.slice(0, this.entries.size - JOURNAL_SESSIONS_KEPT)) this.entries.delete(id);
    }
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.entries)), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
