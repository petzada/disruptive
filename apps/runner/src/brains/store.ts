/**
 * What the API and ACP brains keep of each server session, on the bot's own volume: one file per session
 * (`<dir>/<sessionId>.json`, 0600, written atomically), so a long API history never rewrites the others.
 *
 * - The project the session belongs to: a session is never continued in another project, and a resume id that is not
 *   this session's own is refused (spec M2-04: "Trocar projeto nunca reaproveita histórico ou credenciais indevidas").
 * - The resume id handed to the server in `done`: the API brain's history id, or the ACP agent's session id.
 * - The API brain's history: whole turns only (the owner's message and the model's whole answer), written when the turn
 *   succeeded. A failed turn (model unavailable, credential missing, interrupt) leaves the history as it was: the
 *   conversation is never lost, and the same message given again is sent in full.
 * - The messages whose turn completed: given again (a replay after a restart), they ask for no other turn.
 *
 * A file that exists but does not read or parse whole fails closed (`journal_unavailable`) and is never overwritten.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { canonicalUuid } from "../claude/journal.ts";

export const STORE_TURNS_KEPT = 200;
export const STORE_COMPLETED_KEPT = 200;

const RESUME = /^[A-Za-z0-9._:-]{1,200}$/;

export interface StoredTurn {
  readonly messageId: string;
  readonly user: string;
  readonly assistant: string;
}

export interface SessionEntry {
  readonly projectId: string;
  /** Absent until the brain made its session (ACP: after `session/new`). */
  resumeId?: string;
  turns: StoredTurn[];
  completed: string[];
}

export type StoreFailure = "project_mismatch" | "session_mismatch" | "resume_unavailable" | "journal_unavailable";

export type StorePlan =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly projectId: string;
      /** The session's stored state; absent for a new session. */
      readonly entry?: SessionEntry;
    }
  | { readonly ok: false; readonly code: StoreFailure };

class Broken extends Error {}

function parse(text: string): SessionEntry {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Broken();
  const e = raw as Record<string, unknown>;
  const projectId = canonicalUuid(typeof e.projectId === "string" ? e.projectId : undefined);
  if (!projectId) throw new Broken();
  if (e.resumeId !== undefined && (typeof e.resumeId !== "string" || !RESUME.test(e.resumeId))) throw new Broken();
  if (!Array.isArray(e.turns) || !Array.isArray(e.completed)) throw new Broken();
  const turns: StoredTurn[] = [];
  for (const t of e.turns) {
    if (typeof t !== "object" || t === null) throw new Broken();
    const turn = t as Record<string, unknown>;
    const messageId = canonicalUuid(typeof turn.messageId === "string" ? turn.messageId : undefined);
    if (!messageId || typeof turn.user !== "string" || typeof turn.assistant !== "string") throw new Broken();
    turns.push({ messageId, user: turn.user, assistant: turn.assistant });
  }
  const completed: string[] = [];
  for (const id of e.completed) {
    const messageId = canonicalUuid(typeof id === "string" ? id : undefined);
    if (!messageId) throw new Broken();
    completed.push(messageId);
  }
  return { projectId, ...(e.resumeId !== undefined ? { resumeId: e.resumeId as string } : {}), turns, completed };
}

export class BrainStore {
  private readonly cache = new Map<string, SessionEntry>();
  private readonly broken = new Set<string>();

  /** `dir` undefined: memory only (tests). */
  constructor(private readonly dir: string | undefined) {}

  static inMemory(): BrainStore {
    return new BrainStore(undefined);
  }

  /** What a turn of `sessionId` in `projectId` continues, without writing anything. */
  plan(sessionId: string, projectId: string, resumeId?: string): StorePlan {
    const key = canonicalUuid(sessionId);
    const project = canonicalUuid(projectId);
    if (!key || !project) return { ok: false, code: "session_mismatch" };
    let entry: SessionEntry | undefined;
    try {
      entry = this.load(key);
    } catch {
      return { ok: false, code: "journal_unavailable" };
    }
    if (entry && entry.projectId !== project) return { ok: false, code: "project_mismatch" };
    if (resumeId !== undefined) {
      // Only this session's own resume id: another session's (of any project or conversation) is never continued.
      if (!entry || entry.resumeId === undefined) return { ok: false, code: "resume_unavailable" };
      if (entry.resumeId !== resumeId) return { ok: false, code: "session_mismatch" };
    }
    return { ok: true, sessionId: key, projectId: project, ...(entry ? { entry } : {}) };
  }

  /** Creates or replaces the session's state (a new brain session). */
  bind(sessionId: string, projectId: string, resumeId?: string): SessionEntry {
    const entry: SessionEntry = {
      projectId,
      ...(resumeId !== undefined ? { resumeId } : {}),
      turns: [],
      completed: [],
    };
    this.cache.set(sessionId, entry);
    this.save(sessionId);
    return entry;
  }

  setResume(sessionId: string, resumeId: string): void {
    const entry = this.cache.get(sessionId);
    if (!entry || !RESUME.test(resumeId)) return;
    entry.resumeId = resumeId;
    this.save(sessionId);
  }

  /** The API brain's history of the session, oldest first. */
  turns(sessionId: string): readonly StoredTurn[] {
    return this.cache.get(sessionId)?.turns ?? [];
  }

  resumeOf(sessionId: string): string | undefined {
    return this.cache.get(sessionId)?.resumeId;
  }

  isCompleted(sessionId: string, messageId: string): boolean {
    const id = canonicalUuid(messageId);
    return id !== undefined && (this.cache.get(sessionId)?.completed.includes(id) ?? false);
  }

  /** The turn succeeded: its message never asks for another turn, and (API) its exchange joins the history. */
  complete(sessionId: string, messageId: string, exchange?: { user: string; assistant: string }): void {
    const entry = this.cache.get(sessionId);
    const id = canonicalUuid(messageId);
    if (!entry || !id || entry.completed.includes(id)) return;
    entry.completed.push(id);
    if (entry.completed.length > STORE_COMPLETED_KEPT)
      entry.completed.splice(0, entry.completed.length - STORE_COMPLETED_KEPT);
    if (exchange) {
      entry.turns.push({ messageId: id, user: exchange.user, assistant: exchange.assistant });
      if (entry.turns.length > STORE_TURNS_KEPT) entry.turns.splice(0, entry.turns.length - STORE_TURNS_KEPT);
    }
    this.save(sessionId);
  }

  /** The brain cannot continue the session: the next turn starts a new one in the same project. */
  reset(sessionId: string): void {
    const entry = this.cache.get(sessionId);
    if (!entry) return;
    this.bind(sessionId, entry.projectId);
  }

  private file(sessionId: string): string | undefined {
    return this.dir ? join(this.dir, `${sessionId}.json`) : undefined;
  }

  private load(sessionId: string): SessionEntry | undefined {
    if (this.broken.has(sessionId)) throw new Broken();
    const cached = this.cache.get(sessionId);
    if (cached) return cached;
    const file = this.file(sessionId);
    if (!file) return undefined;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      this.broken.add(sessionId);
      throw new Broken();
    }
    try {
      const entry = parse(text);
      this.cache.set(sessionId, entry);
      return entry;
    } catch {
      this.broken.add(sessionId);
      throw new Broken();
    }
  }

  private save(sessionId: string): void {
    const file = this.file(sessionId);
    const entry = this.cache.get(sessionId);
    if (!file || !entry || !this.dir || this.broken.has(sessionId)) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
}
