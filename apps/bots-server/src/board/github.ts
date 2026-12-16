import type { BoardIssue } from "../../../../packages/contracts/src/bots/board.ts";
import { api, type GitDeps } from "../git/access.ts";
import { BoardError, requireRepo, type Scope } from "./store.ts";

export class BoardGithub {
  constructor(
    readonly deps: GitDeps | undefined,
    readonly scope: Scope,
    readonly deviceToken: string,
  ) {}
  private async read(repo: string, path: string, deadline?: AbortSignal) {
    const deps = this.deps;
    if (!deps) throw new BoardError("unavailable");
    await requireRepo(deps.sql, this.scope, repo);
    const [secret] = await deps.sql.query<{ id: string }>(
      `SELECT s.id FROM vault_secret s JOIN vault_grant g
 ON g.workspace_id=s.workspace_id AND g.secret_id=s.id AND g.purpose=s.purpose
 WHERE s.workspace_id=$1 AND s.type='github_token' AND s.purpose='github_master'
 AND s.revoked_at IS NULL AND g.ade ORDER BY s.id LIMIT 1`,
      [this.scope.workspaceId],
    );
    if (!secret) throw new BoardError("forbidden");
    // O resolver autentica o dispositivo e audita o uso da concessão do dono.
    const resolved = await deps.vault.resolveForProxy(
      { kind: "check", provider: "github", token: this.deviceToken },
      secret.id,
    );
    if (typeof resolved === "string") throw new BoardError(resolved);
    if (!resolved.value || repo.includes(resolved.value)) throw new BoardError("unavailable");
    try {
      const proxy: GitDeps = deadline
        ? { ...deps, github: (url, init) => deps.github(url, { ...init, signal: deadline }) }
        : deps;
      const result = await api(proxy, resolved.value, `${repo}/${path}`);
      if (JSON.stringify(result).includes(resolved.value)) throw new Error();
      return result;
    } catch {
      throw new BoardError("unavailable");
    }
  }
  async issue(repo: string, number: number) {
    const item = projectIssue(repo, await this.read(repo, `issues/${number}`));
    if (!item || item.number !== number) throw new BoardError("not_found");
    return item;
  }
  async list(repo: string, query: string, page: number) {
    const data = await this.read(repo, `issues?state=open&per_page=100&page=${page}`);
    if (!Array.isArray(data)) throw new BoardError("unavailable");
    return {
      items: data.flatMap((raw) => {
        const item = projectIssue(repo, raw);
        return item &&
          raw.state === "open" &&
          `#${item.number} ${item.title}`.toLowerCase().includes(query.toLowerCase())
          ? [item]
          : [];
      }),
    };
  }
  async merged(repo: string, number: number, deadline: AbortSignal) {
    const data = await this.read(repo, `pulls/${number}`, deadline);
    return (
      !!data &&
      typeof data === "object" &&
      "merged" in data &&
      data.merged === true &&
      "number" in data &&
      data.number === number
    );
  }
}
function projectIssue(repo: string, raw: unknown): BoardIssue | undefined {
  if (
    !raw ||
    typeof raw !== "object" ||
    "pull_request" in raw ||
    !("number" in raw) ||
    typeof raw.number !== "number" ||
    !Number.isInteger(raw.number) ||
    raw.number < 1 ||
    raw.number > 2147483647 ||
    !("title" in raw) ||
    typeof raw.title !== "string" ||
    !raw.title.trim() ||
    raw.title.includes("\0")
  )
    return;
  return {
    repo,
    number: raw.number,
    title: raw.title.trim().slice(0, 200),
    url: `https://github.com/${repo}/issues/${raw.number}`,
    untrusted: true,
  };
}
