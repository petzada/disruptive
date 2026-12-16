import type { ToolExecutor } from "../tools/gateway.ts";
import { api, audit, type GitDeps, master } from "./access.ts";
import { validBranch } from "./proxy.ts";
import { authorizedProjectRepo } from "./repos-store.ts";
import { signedBody } from "./signature.ts";

export function createPrExecutor(deps: GitDeps): ToolExecutor {
  return async ({ scope, tool, args }) => {
    if (tool.name !== "git.open_pr") return;
    const { repo, headBranch, baseBranch, title, body = "" } = args;
    const target =
      typeof repo === "string" ? await authorizedProjectRepo(deps.sql, { ...scope, repo, access: "write" }) : undefined;
    if (
      !target ||
      typeof headBranch !== "string" ||
      !validBranch(headBranch) ||
      typeof baseBranch !== "string" ||
      !validBranch(baseBranch) ||
      headBranch === baseBranch ||
      typeof title !== "string" ||
      !title.trim() ||
      typeof body !== "string"
    ) {
      await audit(deps.sql, scope, "git.denied");
      throw new Error("git_denied");
    }
    await audit(deps.sql, scope, "git.open_pr", target.id);
    try {
      const token = await master(deps, scope);
      if (!token || [target.repo, headBranch, baseBranch].some((v) => v.includes(token))) throw new Error();
      const path = `${target.repo}/pulls`;
      const head = `${target.repo.split("/")[0]}:${headBranch}`;
      const open = await api(deps, token, `${path}?${new URLSearchParams({ state: "open", head, base: baseBranch })}`);
      if (!Array.isArray(open) || open.length > 1) throw new Error();
      const payload = { title, body: signedBody(body, scope.botId) };
      const existing = open[0]?.number;
      if (open.length && (!Number.isSafeInteger(existing) || existing < 1)) throw new Error();
      const result = (await (existing
        ? api(deps, token, `${path}/${existing}`, "PATCH", payload)
        : api(deps, token, path, "POST", { ...payload, head: headBranch, base: baseBranch }))) as { number: number };
      if (!Number.isSafeInteger(result.number) || result.number < 1 || (existing && existing !== result.number))
        throw new Error();
      return {
        number: result.number,
        url: `https://github.com/${target.repo}/pull/${result.number}`,
        headBranch,
        baseBranch,
      };
    } catch {
      throw new Error("git_unavailable");
    }
  };
}
