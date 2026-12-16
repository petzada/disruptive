import type { ToolDecider, ToolDeciderResult } from "../machine/channel.ts";
import { MAX_PUSH, readBody } from "./body.ts";
import type { GitCredentials, GitScope } from "./credential.ts";

type Send = (request: Request) => Promise<Response>;
export function unixGit(control: string): Send {
  return (req) => fetch(req, { unix: `${control}.git`, redirect: "error" } as RequestInit);
}

// Somente a entrada de máquina constrói os cabeçalhos privados. Nunca repassa credenciais do runner.
export function machineGit(credentials: GitCredentials, send: Send, max = MAX_PUSH) {
  return async (req: Request, address: string) => {
    try {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      const unauthorized = () => send(new Request("http://git/denied"));
      if (req.method === "POST" && url.pathname === "/git/credential") {
        const instanceId = req.headers.get("x-instance-id") ?? "";
        const record = auth.startsWith("Bearer ") ? credentials.authenticate(instanceId, auth.slice(7), address) : null;
        if (!record) return await unauthorized();
        const runId = req.headers.get("x-run-id") ?? "";
        const sessionId = req.headers.get("x-session-id") ?? "";
        if (![runId, sessionId].every((id) => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)))
          return await unauthorized();
        const response = await send(
          new Request("http://git/scope", {
            headers: { "x-run": JSON.stringify({ botId: record.botId, runId, sessionId }) },
          }),
        );
        if (!response.ok) return response;
        const issued = credentials.issue((await response.json()) as GitScope, instanceId, address);
        return issued ? Response.json(issued, { headers: { "cache-control": "no-store" } }) : await unauthorized();
      }
      const basic = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(auth)?.[1];
      const pair = Buffer.from(basic ?? "", "base64").toString();
      if (!pair.startsWith("x-disruptive:")) return await unauthorized();
      const token = pair.slice("x-disruptive:".length);
      if (!credentials.verify(token, address)) return await unauthorized();
      const body =
        req.method === "POST" ? await readBody(req, url.pathname.endsWith("/git-receive-pack") ? max : MAX_PUSH) : null;
      const claims = credentials.verify(token, address);
      if (!claims) return await unauthorized();
      const headers = new Headers({ "x-claims": JSON.stringify(claims) });
      if (req.method === "POST" && !body) headers.set("x-too-large", "1");
      if (req.headers.get("git-protocol") === "version=2") headers.set("git-protocol", "version=2");
      return await send(new Request(`http://git${url.pathname}${url.search}`, { method: req.method, headers, body }));
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}

// O canal já autenticou a instância e vinculou a chamada ao turno. As demais ferramentas continuam negadas.
export function machinePr(send: Send): ToolDecider {
  return async (call) => {
    if (call.name !== "git.open_pr") return { outcome: "denied" };
    const response = await send(new Request("http://git/open-pr", { method: "POST", body: JSON.stringify(call) }));
    if (!response.ok) return { outcome: "failed" };
    return (await response.json()) as ToolDeciderResult;
  };
}
