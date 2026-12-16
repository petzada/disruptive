import type { ToolDecider } from "../machine/channel.ts";
import { activeScope, api, audit, type GitDeps, master } from "./access.ts";
import { MAX_PUSH, readBody } from "./body.ts";
import type { Claims } from "./credential.ts";
import { parseReceivePackRequest, readPack, walkToOld, ZERO_OID } from "./pack.ts";
import { authorizedProjectRepo } from "./repos-store.ts";

export function validBranch(branch: string) {
  return (
    /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,254}$/.test(branch) &&
    !branch.includes("..") &&
    branch.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock") && !part.endsWith("."))
  );
}

function inspect(body: Uint8Array, defaultBranch?: string) {
  const { commands, packStart } = parseReceivePackRequest(body);
  const branches = new Set<string>();
  for (const { ref, newOid } of commands) {
    const branch = ref.slice("refs/heads/".length);
    if (
      !validBranch(branch) ||
      branch === "main" ||
      branch === "master" ||
      branch === defaultBranch ||
      newOid === ZERO_OID ||
      branches.has(branch)
    )
      throw new Error("protected");
    branches.add(branch);
  }
  const { commits } = readPack(body, packStart);
  const byId = new Map(commits.map((c) => [c.oid, c]));
  for (const { oldOid, newOid } of commands) {
    if (oldOid !== ZERO_OID && !walkToOld(byId, oldOid, newOid)) throw new Error("not fast-forward");
  }
  return branches;
}

// A janela retida impede que um eco do Authorization dividido entre chunks atravesse a fronteira.
function safeStream(stream: ReadableStream<Uint8Array>, token: string, basic: string) {
  const keep = Math.max(token.length, basic.length) - 1;
  let tail = Buffer.alloc(0);
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const data = Buffer.concat([tail, chunk]);
        if (data.includes(token) || data.includes(basic)) {
          controller.terminate();
          return;
        }
        const end = Math.max(0, data.length - keep);
        if (end) controller.enqueue(data.subarray(0, end));
        tail = Buffer.from(data.subarray(end));
      },
      flush(controller) {
        if (tail.length) controller.enqueue(tail);
      },
    }),
  );
}

export async function deny(deps: GitDeps, claims: Claims | null, status: number) {
  await audit(deps.sql, claims, "git.denied");
  return new Response(null, { status, headers: status === 401 ? { "www-authenticate": 'Basic realm="git"' } : {} });
}

export async function proxy(deps: GitDeps, req: Request, claims: Claims | null) {
  try {
    if (!claims) return await deny(deps, null, 401);
    const reject = (status = 403) => deny(deps, claims, status);
    const scope = await activeScope(deps.sql, claims);
    // O desvínculo lógico marca bot_project.removed_at, invalidando activeScope imediatamente.
    if (!scope) {
      const [membership] = await deps.sql.query(
        "SELECT 1 FROM bot_project WHERE workspace_id=$1 AND project_id=$2 AND bot_id=$3 AND removed_at IS NULL",
        [claims.workspaceId, claims.projectId, claims.botId],
      );
      return await reject(membership ? 401 : 403);
    }
    if (
      scope.projectId !== claims.projectId ||
      scope.workspaceId !== claims.workspaceId ||
      scope.revision !== claims.revision ||
      Date.now() >= claims.expiresAt
    )
      return await reject(401);
    const url = new URL(req.url);
    const match =
      /^\/git\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(
        url.pathname,
      );
    if (!match?.[1]) return await reject();
    const discovery = match[2] === "info/refs";
    const service = discovery ? url.searchParams.get("service") : match[2];
    if (
      req.method !== (discovery ? "GET" : "POST") ||
      (service !== "git-upload-pack" && service !== "git-receive-pack") ||
      url.search !== (discovery ? `?service=${service}` : "")
    )
      return await reject();
    const write = service === "git-receive-pack";
    const repo = await authorizedProjectRepo(deps.sql, { ...scope, repo: match[1], access: write ? "write" : "read" });
    if (!repo) return await reject();
    if (req.headers.has("x-too-large")) return await reject(413);
    const body = discovery ? null : await readBody(req, write ? (deps.maxPushBytes ?? MAX_PUSH) : MAX_PUSH);
    if (!discovery && !body) return await reject(413);
    let branches: Set<string> | undefined;
    if (write && body) {
      try {
        branches = inspect(body, repo.defaultBranch);
      } catch {
        return await reject();
      }
    }
    await audit(deps.sql, scope, write ? "git.push" : "git.read", repo.id);
    const token = await master(deps, scope);
    if (!token) return await reject();
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    if (branches) {
      let metadata: { default_branch?: unknown };
      try {
        metadata = (await api(deps, token, repo.repo)) as { default_branch?: unknown };
      } catch {
        return new Response(null, { status: 502 });
      }
      if (typeof metadata?.default_branch !== "string" || branches.has(metadata.default_branch)) return await reject();
    }
    try {
      const headers = new Headers({ authorization: `Basic ${basic}`, "user-agent": "git/disruptive" });
      if (req.headers.get("git-protocol") === "version=2") headers.set("git-protocol", "version=2");
      if (body) headers.set("content-type", `application/x-${service}-request`);
      const response = await deps.github(`https://github.com/${repo.repo}.git/${match[2]}${url.search}`, {
        method: req.method,
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(120000),
      });
      const mime = `application/x-${service}${discovery ? "-advertisement" : "-result"}`;
      if (response.status !== 200 || !response.body || response.headers.get("content-type")?.split(";")[0] !== mime)
        return new Response(null, { status: 502 });
      return new Response(safeStream(response.body, token, basic), {
        headers: { "content-type": mime, "cache-control": "no-store" },
      });
    } catch {
      return new Response(null, { status: 502 });
    }
  } catch {
    return new Response(null, { status: 503 });
  }
}

// Exclusivo do socket Unix privado entre os dois processos.
export function gitBackend(deps: GitDeps, decide?: ToolDecider) {
  return async (req: Request) => {
    try {
      if (decide && req.method === "POST" && new URL(req.url).pathname === "/open-pr") {
        const call = (await req.json()) as Parameters<ToolDecider>[0];
        if (call.name !== "git.open_pr") return new Response(null, { status: 403 });
        return Response.json((await decide(call)) ?? { outcome: "denied" });
      }
      const run = req.headers.get("x-run");
      if (run) {
        const scope = await activeScope(deps.sql, JSON.parse(run));
        return scope ? Response.json(scope) : await deny(deps, null, 401);
      }
      return await proxy(deps, req, JSON.parse(req.headers.get("x-claims") ?? "null"));
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
