import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitClient } from "./client.ts";
import { safeCheckout } from "./guard.ts";

test("recusa GitHub direto, outros hosts, pushurl, helpers e reescritas locais", () => {
  const remote = "http://machine:3100/git/a/b.git";
  const origin = "remote.origin.url\n";
  expect(safeCheckout(`${origin}${remote}\0`, remote)).toBe(true);
  for (const url of [
    "https://github.com/a/b.git",
    "git@github.com:a/b.git",
    "http://machine:3100.evil/git/a/b.git",
    "file:///tmp/a",
  ])
    expect(safeCheckout(`${origin}${url}\0`, remote)).toBe(false);
  for (const key of [
    "remote.origin.pushurl",
    "remote.other.url",
    "credential.helper",
    "url.evil.insteadof",
    "include.path",
    "core.sshcommand",
    "http.proxy",
  ])
    expect(safeCheckout(`${origin}${remote}\0${key}\nevil\0`, remote)).toBe(false);
});

test("Git real usa Basic efêmero e não devolve nem grava credenciais", async () => {
  const root = await mkdtemp(join(tmpdir(), "guard-"));
  const token = "sentinela.credencial";
  const basic = `Basic ${Buffer.from(`x-disruptive:${token}`).toString("base64")}`;
  const calls: string[] = [];
  let fail = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (
        url.pathname === "/git/credential" &&
        req.method === "POST" &&
        req.headers.get("authorization") === "Bearer instance-secret" &&
        req.headers.get("x-instance-id") === "instance" &&
        req.headers.get("x-run-id") === "run" &&
        req.headers.get("x-session-id") === "session"
      ) {
        calls.push("issue");
        return Response.json({ token, expiresAt: Date.now() + 60000 });
      }
      if (url.pathname !== "/git/a/b.git/info/refs") return new Response(null, { status: 404 });
      if (req.headers.get("authorization") !== basic)
        return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="git"' } });
      calls.push("authenticated");
      if (fail)
        return new Response(`${token}${basic}github-sentinel`, {
          status: 403,
          headers: { "content-type": "text/plain" },
        });
      return new Response("001e# service=git-upload-pack\n00000000", {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      });
    },
  });
  try {
    const run = new AbortController();
    const client = gitClient(
      {
        url: `ws://127.0.0.1:${server.port}/api/machines/connect`,
        botId: "bot",
        instanceId: "instance",
        credential: "instance-secret",
      },
      { runId: "run", sessionId: "session", signal: run.signal },
      root,
    );
    expect(await client({ action: "clone", repo: "a/b" })).toEqual({ ok: true, stderr: "" });
    fail = true;
    expect(await client({ action: "fetch", repo: "a/b" })).toEqual({ ok: false, stderr: "git_failed" });
    expect(calls).toEqual(["issue", "authenticated", "issue", "authenticated"]);
    for await (const file of new Bun.Glob("**/*").scan({ cwd: root, dot: true, onlyFiles: true })) {
      const content = await readFile(join(root, file), "utf8");
      for (const secret of [token, basic, "instance-secret", "github-sentinel", "RUNNER_GIT_PASSWORD"])
        expect(content).not.toContain(secret);
    }
    const cwd = join(root, "a@b");
    expect(Bun.spawnSync(["git", "remote", "set-url", "origin", "https://github.com/a/b.git"], { cwd }).exitCode).toBe(
      0,
    );
    expect(await client({ action: "push", repo: "a/b", branch: "work" })).toEqual({ ok: false, stderr: "git_denied" });
    expect(calls).toHaveLength(4);
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
