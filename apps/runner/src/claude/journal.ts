/**
 * The runner's memory of its CLI sessions, on the bot's own volume (it outlives the container instance). For each
 * server session (`sessionId`, one per bot, project and conversation on the server) it keeps:
 *
 * - the project it belongs to: a session is never used for another project, and a CLI session already bound to one
 *   server session is never resumed for another, of any project or conversation (spec M2-04: "Trocar projeto nunca
 *   reaproveita histórico");
 * - the CLI session behind it and whether the CLI already created it (then the next turn resumes it);
 * - what happened to each owner message, by `messageId`:
 *   - `accepted`: the CLI is provably working on it (the model answered, not an error). Given again after a restart,
 *     it is not written twice: the CLI is asked to go on instead;
 *   - `completed`: the turn of that message succeeded. Given again, it asks for no other turn at all;
 *   - nothing recorded: it never got past the CLI (a refused sign-in, a plan limit, a crash before the model answered),
 *     so it is written again in full.
 *
 * Every id is a UUID kept in lower case (the CLI's too), so another spelling of the same id is the same id.
 *
 * Writes are atomic (temporary file and rename) and the file is 0600. A missing file starts empty. A file that exists
 * but cannot be read or does not parse whole fails closed: no binding is made and the file is never overwritten, so
 * the owner can inspect it (the runs end with `journal_unavailable`).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const JOURNAL_SESSIONS_KEPT = 500;
export const JOURNAL_MESSAGES_KEPT = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The canonical form of a UUID, or undefined when it is not one. */
export function canonicalUuid(value: string | undefined): string | undefined {
  return value !== undefined && UUID.test(value) ? value.toLowerCase() : undefined;
}

export type MessageState = "accepted" | "completed";

interface Entry {
  projectId: string;
  cliSession: string;
  created: boolean;
  /** Message ids in the order they were recorded, with their state. */
  messages: [string, MessageState][];
  usedAt: number;
}

export type BindFailure = "project_mismatch" | "session_mismatch" | "resume_unavailable" | "journal_unavailable";

/** What a turn would bind to. Nothing is written until `commit`. */
export type Binding =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly projectId: string;
      readonly cliSession: string;
      readonly resume: boolean;
    }
  | { readonly ok: false; readonly code: BindFailure };

class CorruptJournal extends Error {}

function parse(text: string): Map<string, Entry> {
  const out = new Map<string, Entry>();
  if (text.trim() === "") return out;
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new CorruptJournal();
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const sessionId = canonicalUuid(id);
    if (!sessionId || sessionId !== id || typeof value !== "object" || value === null) throw new CorruptJournal();
    const e = value as Record<string, unknown>;
    const projectId = canonicalUuid(typeof e.projectId === "string" ? e.projectId : undefined);
    const cliSession = canonicalUuid(typeof e.cliSession === "string" ? e.cliSession : undefined);
    if (!projectId || !cliSession || typeof e.created !== "boolean" || typeof e.usedAt !== "number")
      throw new CorruptJournal();
    if (!Array.isArray(e.messages)) throw new CorruptJournal();
    const messages: [string, MessageState][] = [];
    for (const m of e.messages) {
      if (!Array.isArray(m) || m.length !== 2) throw new CorruptJournal();
      const messageId = canonicalUuid(typeof m[0] === "string" ? m[0] : undefined);
      if (!messageId || (m[1] !== "accepted" && m[1] !== "completed")) throw new CorruptJournal();
      messages.push([messageId, m[1]]);
    }
    out.set(sessionId, { projectId, cliSession, created: e.created, messages, usedAt: e.usedAt });
  }
  return out;
}

export class SessionJournal {
  private readonly entries: Map<string, Entry>;
  /** The file exists but could not be read or parsed: nothing is bound and nothing is written. */
  readonly broken: boolean;

  constructor(
    private readonly file: string | undefined,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = () => crypto.randomUUID(),
  ) {
    let entries = new Map<string, Entry>();
    let broken = false;
    if (file) {
      let text: string | undefined;
      try {
        text = readFileSync(file, "utf8");
      } catch (error) {
        // Missing: first start. Anything else (permissions, a folder in its place): fail closed.
        if ((error as { code?: string }).code !== "ENOENT") broken = true;
      }
      if (text !== undefined) {
        try {
          entries = parse(text);
        } catch {
          broken = true;
        }
      }
    }
    this.entries = entries;
    this.broken = broken;
  }

  /** A journal kept in memory only (tests). */
  static inMemory(now?: () => number, newId?: () => string): SessionJournal {
    return new SessionJournal(undefined, now, newId);
  }

  /**
   * What a turn of `sessionId` in `projectId` binds to, without writing anything. `resumeId` (the server's) wins when
   * it is no other session's; without it, a CLI session already created is resumed, otherwise a new one is made.
   */
  plan(sessionId: string, projectId: string, resumeId?: string): Binding {
    if (this.broken) return { ok: false, code: "journal_unavailable" };
    const key = canonicalUuid(sessionId);
    const project = canonicalUuid(projectId);
    if (!key || !project) return { ok: false, code: "session_mismatch" };
    const entry = this.entries.get(key);
    if (entry && entry.projectId !== project) return { ok: false, code: "project_mismatch" };
    let resume: string | undefined;
    if (resumeId !== undefined) {
      resume = canonicalUuid(resumeId);
      if (!resume) return { ok: false, code: "resume_unavailable" };
      for (const [other, e] of this.entries)
        if (other !== key && e.cliSession === resume)
          return { ok: false, code: e.projectId !== project ? "project_mismatch" : "session_mismatch" };
    }
    if (resume !== undefined) return { ok: true, sessionId: key, projectId: project, cliSession: resume, resume: true };
    if (entry)
      return { ok: true, sessionId: key, projectId: project, cliSession: entry.cliSession, resume: entry.created };
    return { ok: true, sessionId: key, projectId: project, cliSession: this.newId().toLowerCase(), resume: false };
  }

  /** Records a planned binding once the turn really starts. */
  commit(binding: Extract<Binding, { ok: true }>): void {
    if (this.broken) return;
    const entry = this.entries.get(binding.sessionId);
    if (entry && entry.cliSession === binding.cliSession) {
      entry.created = entry.created || binding.resume;
      entry.usedAt = this.now();
    } else {
      // Another CLI session (the server's resume id, or a new one): the message states belong to the old one.
      this.entries.set(binding.sessionId, {
        projectId: binding.projectId,
        cliSession: binding.cliSession,
        created: binding.resume,
        messages: [],
        usedAt: this.now(),
      });
    }
    this.save();
  }

  /** The CLI created the session it was started with. Any other id is refused (false). */
  markCreated(sessionId: string, cliSession: string): boolean {
    const entry = this.entries.get(canonicalUuid(sessionId) ?? "");
    const cli = canonicalUuid(cliSession);
    if (!entry || !cli || cli !== entry.cliSession) return false;
    if (!entry.created) {
      entry.created = true;
      this.save();
    }
    return true;
  }

  messageState(sessionId: string, messageId: string): MessageState | undefined {
    const entry = this.entries.get(canonicalUuid(sessionId) ?? "");
    const id = canonicalUuid(messageId);
    return entry?.messages.find((m) => m[0] === id)?.[1];
  }

  /** The CLI is working on the message (`accepted`) or finished its turn (`completed`). Never goes back. */
  markMessage(sessionId: string, messageId: string, state: MessageState): void {
    const entry = this.entries.get(canonicalUuid(sessionId) ?? "");
    const id = canonicalUuid(messageId);
    if (!entry || !id) return;
    const found = entry.messages.find((m) => m[0] === id);
    if (found) {
      if (found[1] === state || found[1] === "completed") return;
      found[1] = state;
    } else {
      entry.messages.push([id, state]);
      if (entry.messages.length > JOURNAL_MESSAGES_KEPT)
        entry.messages.splice(0, entry.messages.length - JOURNAL_MESSAGES_KEPT);
    }
    this.save();
  }

  /** The CLI cannot resume the session: the next turn starts a new one (same project). */
  reset(sessionId: string): void {
    const entry = this.entries.get(canonicalUuid(sessionId) ?? "");
    if (!entry) return;
    entry.cliSession = this.newId().toLowerCase();
    entry.created = false;
    entry.messages = [];
    this.save();
  }

  projectOf(sessionId: string): string | undefined {
    return this.entries.get(canonicalUuid(sessionId) ?? "")?.projectId;
  }

  private save(): void {
    if (this.broken) return;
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
