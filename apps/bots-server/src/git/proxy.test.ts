import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { CREDENTIAL_TTL_MS, CredentialStore } from "../machine/credentials.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { createToolGateway } from "../tools/gateway.ts";
import { vaultResolver } from "../vault/resolve.ts";
import type { GitDeps } from "./access.ts";
import { GitCredentials, type GitScope } from "./credential.ts";
import { machineGit, machinePr } from "./internal.ts";
import { ZERO_OID } from "./pack.ts";
import { createPrExecutor } from "./pr-tool.ts";
import { gitBackend } from "./proxy.ts";

const ip = "172.19.0.5";
test("HMAC confere assinatura, vínculo, endereço, vencimento exato e revogação", () => {
  let now = 100;
  const store = new CredentialStore(() => now);
  const git = new GitCredentials(store, () => now);
  const scope: GitScope = { workspaceId: "w", projectId: "p", botId: "b", revision: "1", runId: "r", sessionId: "s" };
  const { instanceId } = store.issue("b");
  expect(git.issue(scope, instanceId, ip)).toBeNull();
  store.activate(instanceId, ip);
  expect(git.issue({ ...scope, botId: "other" }, instanceId, ip)).toBeNull();
  const issued = git.issue(scope, instanceId, ip);
  if (!issued) throw new Error();
  const { token } = issued;
  const claims = git.verify(token, ip);
  expect(claims).toMatchObject({ ...scope, instanceId, expiresAt: 100 + CREDENTIAL_TTL_MS });
  for (const key of ["instanceId", "botId", "projectId"]) {
    const body = Buffer.from(JSON.stringify({ ...claims, [key]: "other" })).toString("base64url");
    expect(git.verify(`${body}.${token.split(".")[1]}`, ip)).toBeNull();
  }
  expect(git.verify(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), ip)).toBeNull();
  expect(git.verify(token, "172.19.0.6")).toBeNull();
  now = issued.expiresAt - 1;
  expect(git.verify(token, ip)).toBeTruthy();
  now++;
  expect(git.verify(token, ip)).toBeNull();
  const next = store.issue("b");
  store.activate(next.instanceId, ip);
  const fresh = git.issue(scope, next.instanceId, ip);
  if (!fresh) throw new Error();
  store.revokeBot("b");
  expect(git.verify(fresh.token, ip)).toBeNull();
});

const store = new CredentialStore();
const git = new GitCredentials(store);
const botId = crypto.randomUUID(),
  runId = crypto.randomUUID(),
  sessionId = crypto.randomUUID(),
  projectId = crypto.randomUUID(),
  workspaceId = crypto.randomUUID();
const instance = store.issue(botId);
store.activate(instance.instanceId, ip);
const sentinel = "ghp_SentinelSecretThatMustStayInVault";
let sql: SqlClient, deps: GitDeps;
const calls: string[] = [];
const github: GitDeps["github"] = async (url, init) => {
  calls.push(`${init.method} ${url}`);
  if (init.redirect !== "error") throw new Error();
  const auth = new Headers(init.headers).get("authorization");
  if (url.startsWith("https://api.github.com/")) {
    if (auth !== `Bearer ${sentinel}`) throw new Error();
    if (url.includes("/pulls")) return Response.json(init.method === "GET" ? [] : { number: 7, url: sentinel });
    return Response.json({ default_branch: "production" });
  }
  if (auth !== `Basic ${Buffer.from(`x-access-token:${sentinel}`).toString("base64")}`) throw new Error();
  const service = url.includes("git-receive-pack") ? "git-receive-pack" : "git-upload-pack";
  return new Response("git data", {
    headers: {
      "x-token": sentinel,
      "content-type": `application/x-${service}${init.method === "GET" ? "-advertisement" : "-result"}`,
    },
  });
};
beforeAll(async () => {
  ({ client: sql } = await createPgliteClient());
  await migrate(sql);
  const conv = crypto.randomUUID(),
    msg = crypto.randomUUID(),
    secret = crypto.randomUUID();
  await sql.exec(`
 INSERT INTO workspace(id,name) VALUES ('${workspaceId}','Git');
 INSERT INTO project(id,workspace_id,name,personal) VALUES ('${projectId}','${workspaceId}','Pessoal',true);
 INSERT INTO bot(id,workspace_id,name,face,brain) VALUES ('${botId}','${workspaceId}','Bot','{"color":"blue","accessory":"none"}','{"kind":"claude","model":"test"}');
 INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES ('${workspaceId}','${botId}','${projectId}');
 INSERT INTO conversation(id,workspace_id,bot_id,project_id) VALUES ('${conv}','${workspaceId}','${botId}','${projectId}');
 INSERT INTO bot_session(id,workspace_id,bot_id,project_id,conversation_id,slot,brain_kind) VALUES ('${sessionId}','${workspaceId}','${botId}','${projectId}','${conv}',0,'claude');
 INSERT INTO message(id,workspace_id,conversation_id,role,text,run_id) VALUES ('${msg}','${workspaceId}','${conv}','owner','git','${runId}');
 INSERT INTO bot_turn(workspace_id,bot_id,project_id,conversation_id,run_id,message_id,slot,session_id,state)
 VALUES ('${workspaceId}','${botId}','${projectId}','${conv}','${runId}','${msg}',0,'${sessionId}','running');
 INSERT INTO project_repo(workspace_id,project_id,repo,default_branch) VALUES ('${workspaceId}','${projectId}','org/repo','stable');
 INSERT INTO vault_secret(id,workspace_id,name,type,purpose,ciphertext) VALUES ('${secret}','${workspaceId}','github','github_token','github_master','sealed');
 INSERT INTO vault_grant(workspace_id,secret_id,purpose,all_bots) VALUES ('${workspaceId}','${secret}','github_master',true);
 `);
  deps = { sql, vault: vaultResolver(sql, async () => sentinel, store), github };
}, 60000);
beforeEach(async () => {
  calls.length = 0;
  await sql.query(
    "INSERT INTO bot_git_permission(workspace_id,bot_id,git_read,git_write) VALUES ($1,$2,true,true) ON CONFLICT (workspace_id,bot_id) DO UPDATE SET git_read=true,git_write=true,updated_at=now()",
    [workspaceId, botId],
  );
});
afterAll(async () => {
  await sql.close();
});

async function issue() {
  const response = await machineGit(git, gitBackend(deps))(
    new Request("http://machine/git/credential", {
      method: "POST",
      headers: {
        authorization: `Bearer ${instance.credential}`,
        "x-instance-id": instance.instanceId,
        "x-run-id": runId,
        "x-session-id": sessionId,
      },
    }),
    ip,
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { token: string }).token;
}
const refs = "info/refs?service=git-upload-pack";
function request(token: string, path = refs, body?: Buffer, options: Partial<GitDeps> = {}) {
  const headers = {
    authorization: `Basic ${Buffer.from(`x-disruptive:${token}`).toString("base64")}`,
    "x-claims": "spoof",
    "x-run": "spoof",
  };
  return machineGit(git, gitBackend({ ...deps, ...options }))(
    new Request(`http://machine/git/${path}`, { method: body ? "POST" : "GET", headers, ...(body ? { body } : {}) }),
    ip,
  );
}
const old = "1".repeat(40);
function push(ref = "refs/heads/bot/work", parent = old, previous = old, remove = false) {
  const commit = Buffer.from(`tree ${"2".repeat(40)}\nparent ${parent}\n\nchange\n`);
  const oid = createHash("sha1").update(`commit ${commit.length}\0`).update(commit).digest("hex");
  const command = `${previous} ${remove ? ZERO_OID : oid} ${ref}\0 report-status\n`;
  const header = Buffer.from(`${(command.length + 4).toString(16).padStart(4, "0") + command}0000`);
  const pack = Buffer.concat([
    Buffer.from("5041434b0000000200000001", "hex"),
    Buffer.from([0x90 | (commit.length & 15), commit.length >> 4]),
    deflateSync(commit),
  ]);
  return Buffer.concat([header, pack, createHash("sha1").update(pack).digest()]);
}
const read = `Org/Repo.git/${refs}`,
  write = "org/repo/git-receive-pack";
test("desvínculo lógico revoga a credencial mesmo com turno em execução", async () => {
  const token = await issue();
  const link = [workspaceId, botId, projectId];
  const update = "UPDATE bot_project SET removed_at = $4 WHERE workspace_id=$1 AND bot_id=$2 AND project_id=$3";
  await sql.query(update, [...link, new Date().toISOString()]);
  try {
    expect((await request(token, read)).status).toBe(403);
    expect(calls).toHaveLength(0);
  } finally {
    await sql.query(update, [...link, null]);
  }
});

test("matriz do projeto, comandos, fast-forward e recusa auditada", async () => {
  await sql.exec("DELETE FROM bot_git_permission");
  const none = await issue();
  expect((await request(none, read)).status).toBe(403);
  await sql.query("INSERT INTO bot_git_permission(workspace_id,bot_id,git_read) VALUES ($1,$2,true)", [
    workspaceId,
    botId,
  ]);
  expect((await request(none, read)).status).toBe(401);
  const ro = await issue();
  for (const path of ["org/other/", "org//repo/", "org/a..b/", "org/%2frepo/"])
    expect((await request(ro, path + refs)).status).toBe(403);
  expect((await request(ro, write, push())).status).toBe(403);
  expect((await request(ro, "org/repo/info/refs?service=git-receive-pack")).status).toBe(403);
  expect(calls).toHaveLength(0);
  const response = await request(ro, read);
  expect(response.status).toBe(200);
  expect(response.headers.get("x-token")).toBeNull();
  expect(await response.text()).toBe("git data");
  expect((await request(ro, "org/repo/git-upload-pack", Buffer.from("0000"))).status).toBe(200);
  await sql.exec("UPDATE bot_git_permission SET git_write=true,updated_at=now()");
  const rw = await issue();
  for (const ref of ["refs/heads/main", "refs/heads/master", "refs/heads/stable", "refs/tags/v1", "refs/notes/foo"])
    expect((await request(rw, write, push(ref))).status).toBe(403);
  for (const payload of [
    push(undefined, old, old, true),
    push("refs/heads/main", old, old, true),
    push(undefined, `${"3".repeat(40)}\n\nparent ${old}`),
    push(undefined, "3".repeat(40)),
    push().subarray(0, -1),
    Buffer.from("0000"),
  ])
    expect((await request(rw, write, payload)).status).toBe(403);
  expect((await request(rw, write, push(), { maxPushBytes: 50 })).status).toBe(413);
  expect((await request(rw, "org/other/git-receive-pack", push())).status).toBe(403);
  const valid = push();
  const prefix = valid.subarray(0, valid.indexOf("PACK") - 4);
  const second = Buffer.from(`${old} ${"2".repeat(40)} refs/heads/main`);
  expect(
    (
      await request(
        rw,
        write,
        Buffer.concat([
          prefix,
          Buffer.from((second.length + 4).toString(16).padStart(4, "0")),
          second,
          valid.subarray(prefix.length),
        ]),
      )
    ).status,
  ).toBe(403);
  expect(calls).toHaveLength(2);
  expect((await request(rw, write, push("refs/heads/production"))).status).toBe(403);
  expect((await request(rw, write, push())).status).toBe(200);
  expect((await request(rw, write, push("refs/heads/dsr/new", old, ZERO_OID))).status).toBe(200);
  expect(calls.at(-1)).toBe("POST https://github.com/org/repo.git/git-receive-pack");
  expect((await sql.query("SELECT * FROM audit_log WHERE action='git.denied'")).length).toBeGreaterThan(10);
}, 30000);
test("401 uniforme, auditoria indisponível, isolamento de projeto e sentinela", async () => {
  const token = await issue();
  const prior = calls.length;
  for (const bad of ["", "invalid", `${token}x`]) {
    const response = await request(bad, read);
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
    expect(response.headers.get("www-authenticate")).toBe('Basic realm="git"');
  }
  const broken = {
    ...sql,
    transaction: async () => {
      throw new Error(sentinel);
    },
  };
  expect((await request(token, read, undefined, { sql: broken })).status).toBe(503);
  expect((await request("bad", read, undefined, { sql: broken })).status).toBe(503);
  const named = crypto.randomUUID();
  await sql.query("INSERT INTO project(id,workspace_id,name) VALUES ($1,$2,'Outro')", [named, workspaceId]);
  await sql.query("INSERT INTO project_repo(workspace_id,project_id,repo) VALUES ($1,$2,'org/named')", [
    workspaceId,
    named,
  ]);
  expect((await request(token, `org/named/${refs}`)).status).toBe(403);
  const claims = git.verify(token, ip);
  if (!claims) throw new Error();
  const missing = git.issue({ ...claims, projectId: named, runId: crypto.randomUUID() }, instance.instanceId, ip);
  if (!missing) throw new Error();
  expect((await request(missing.token, `org/named/${refs}`)).status).toBe(403);
  await sql.query("INSERT INTO bot_project(workspace_id,bot_id,project_id) VALUES ($1,$2,$3)", [
    workspaceId,
    botId,
    named,
  ]);
  expect((await request(token, `org/named/${refs}`)).status).toBe(403);
  expect(calls).toHaveLength(prior);
  for (const upstream of [
    async () => new Response(sentinel, { status: 400, headers: { "x-echo": sentinel } }),
    async () => {
      throw new Error(sentinel);
    },
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from(`prefix${sentinel.slice(0, 7)}`));
            controller.enqueue(Buffer.from(sentinel.slice(7)));
            controller.close();
          },
        }),
        { headers: { "content-type": "application/x-git-upload-pack-advertisement", "x-echo": sentinel } },
      ),
  ]) {
    const res = await request(token, read, undefined, { github: upstream });
    expect(JSON.stringify([...res.headers]) + (await res.text())).not.toContain(sentinel);
  }
  expect(JSON.stringify(await sql.query("SELECT * FROM audit_log"))).not.toContain(sentinel);
});

test("gateway cria e atualiza PR sem repassar dados do provedor nem erros", async () => {
  const logs: unknown[] = [];
  const run = (upstream: GitDeps["github"], suggestOpen?: boolean) => {
    const gateway = createToolGateway({
      sql,
      log: (...args) => logs.push(args),
      resolvePolicy: () => ({ grants: new Set(["tool:git.open_pr", "ade:suggest"]) }),
      executeTool: createPrExecutor({ ...deps, github: upstream }),
    });
    return machinePr(gitBackend(deps, gateway.asToolDecider()))({
      botId,
      runId,
      sessionId,
      callId: crypto.randomUUID(),
      name: "git.open_pr",
      args: { repo: "org/repo", title: "Mudança", headBranch: "bot/work", baseBranch: "main", suggestOpen },
    });
  };
  const created = await run(github);
  expect(created?.outcome).toBe("allowed");
  if (created?.outcome !== "allowed") throw new Error();
  expect(created.result).toEqual({
    number: 7,
    url: "https://github.com/org/repo/pull/7",
    headBranch: "bot/work",
    baseBranch: "main",
  });
  expect(await sql.query("SELECT repo, branch, pr_number, url FROM ade_suggestion WHERE run_id=$1", [runId])).toEqual([
    { repo: "org/repo", branch: "bot/work", pr_number: 7, url: "https://github.com/org/repo/pull/7" },
  ]);
  const updated = await run(async (url, init) =>
    init.method === "GET" ? Response.json([{ number: 7 }]) : github(url, init),
  );
  expect(updated?.outcome).toBe("allowed");
  expect(calls.at(-1)).toBe("PATCH https://api.github.com/repos/org/repo/pulls/7");
  expect((await run(github, false))?.outcome).toBe("allowed");
  const failure = await run(async () => {
    throw new Error(sentinel);
  });
  expect(failure?.outcome).toBe("failed");
  expect(await sql.query("SELECT id FROM ade_suggestion WHERE run_id=$1", [runId])).toHaveLength(2);
  expect(JSON.stringify([created, updated, failure, logs, await sql.query("SELECT * FROM audit_log")])).not.toContain(
    sentinel,
  );
});
