import { expect, test } from "bun:test";
import { createApp } from "../app.ts";
import { captureLogs, login, makeDeviceApp, ORIGIN, pairDevice, setupDatabase } from "../testing/devices.ts";
import { probe } from "./providers.ts";

const sentinel = `sentinela-${crypto.randomUUID()}`;
const scopes = { "X-OAuth-Scopes": "repo, workflow, read:org" };
const allowed = {
  github: "https://api.github.com/user",
  cloudflare: "https://api.cloudflare.com/client/v4/user/tokens/verify",
  anthropic: "https://api.anthropic.com/v1/models?limit=1",
};
for (const provider of ["github", "cloudflare", "anthropic"] as const) {
  test(`${provider} só usa leitura e distingue os cinco estados`, async () => {
    const calls: string[] = [];
    for (const [code, state] of [
      [0, "absent"],
      [200, "ok"],
      [401, "invalid"],
      [403, "missing_scope"],
      [429, "unavailable"],
      [503, "unavailable"],
    ] as const) {
      const result = await probe(provider, code ? sentinel : undefined, async (url, init) => {
        calls.push([init.method, url, init.redirect].join(" "));
        const headers = new Headers(init.headers);
        if (provider === "anthropic") expect(headers.get("x-api-key") === sentinel).toBe(true);
        else expect(headers.get("authorization") === `Bearer ${sentinel}`).toBe(true);
        return Response.json(
          { data: [], success: true, result: { status: "active" }, sentinel },
          { status: code, headers: scopes },
        );
      });
      expect(result).toBe(state);
    }
    expect(calls).toEqual(Array(5).fill(`GET ${allowed[provider]} error`));
    expect(
      await probe(provider, sentinel, async () => {
        throw new Error(sentinel);
      }),
    ).toBe("unavailable");
  });
}

test("escopos completos e token Cloudflare ativo são obrigatórios", async () => {
  for (const value of ["repo,workflow", "repo,read:org", "workflow,read:org", "public_repo,workflow,read:org", ""]) {
    expect(
      await probe("github", sentinel, async () => new Response(null, { headers: { "x-oauth-scopes": value } })),
    ).toBe("missing_scope");
  }
  expect(
    await probe("cloudflare", sentinel, async () => Response.json({ success: true, result: { status: "disabled" } })),
  ).toBe("invalid");
  expect(
    await probe("cloudflare", sentinel, async () =>
      Response.json({ success: false, errors: [{ code: 1000 }] }, { status: 403 }),
    ),
  ).toBe("invalid");
});

test("rotas revalidam leitura auditada após troca, perda de acesso e revogação", async () => {
  const { client } = await setupDatabase();
  const logs = captureLogs();
  try {
    const devices = makeDeviceApp(client).app;
    const { token } = await pairDevice(devices, await login(devices));
    const sealed = new Map<string, string>();
    const calls: string[] = [];
    const app = createApp({
      isReady: async () => true,
      vault: {
        client,
        webOrigin: ORIGIN,
        socket: async (op, _id, _type, data) => {
          if (op === "seal") {
            const key = crypto.randomUUID();
            sealed.set(key, data);
            return key;
          }
          return sealed.get(data) ?? "";
        },
        requestProvider: async (url, init) => {
          calls.push(`${init.method} ${url}`);
          const rotated =
            new Headers(init.headers).get("authorization") === `Bearer ${sentinel}2` ||
            new Headers(init.headers).get("x-api-key") === `${sentinel}2`;
          if (url !== allowed.github)
            return Response.json(
              { success: true, result: { status: "active" }, data: [], sentinel },
              { status: rotated ? 401 : 200 },
            );
          return new Response(sentinel, { status: rotated ? 401 : 200, headers: scopes });
        },
      },
    });
    const request = async (method: string, path: string, body?: unknown) => {
      const res = await app.request(`/api/v1/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const raw = await res.text();
      expect(raw).not.toContain(sentinel);
      expect(res.headers.get("cache-control")).toBe("no-store");
      return { status: res.status, data: raw ? JSON.parse(raw) : null };
    };
    const check = async () => (await request("POST", "connections/github/check", {})).data.state;
    expect((await request("GET", "connections")).data.items.map((i: { state: string }) => i.state)).toEqual(
      Array(4).fill("absent"),
    );
    expect((await request("POST", "connections/github/check", { value: sentinel })).status).toBe(400);
    expect((await request("POST", "connections/ci/check", {})).status).toBe(400);
    const created = await request("POST", "secrets", {
      name: "master",
      type: "github_token",
      access: { ade: true },
      value: sentinel,
    });
    expect(created.status).toBe(201);
    const path = `secrets/${created.data.id}`;
    // Neither an explicit id nor a generic API key can redirect a secret to another provider.
    const unrelated = await request("POST", "secrets", {
      name: "another_service",
      type: "api_key",
      access: { ade: true },
      value: sentinel,
    });
    expect(unrelated.status).toBe(201);
    for (const [provider, secretId] of [
      ["cloudflare", created.data.id],
      ["anthropic", unrelated.data.id],
    ]) {
      const res = await request("POST", `connections/${provider}/check`, { secretId });
      expect(res.data.state).toBe("absent");
    }
    expect(calls).toHaveLength(0);
    expect(await check()).toBe("ok");
    expect((await request("PATCH", path, { version: 1, value: `${sentinel}2` })).status).toBe(200);
    expect(await check()).toBe("invalid");
    expect((await request("PATCH", path, { version: 2, access: { ade: false } })).status).toBe(200);
    expect(await check()).toBe("missing_scope");
    expect((await request("DELETE", path)).status).toBe(204);
    expect(await check()).toBe("absent");
    expect(calls).toEqual(Array(2).fill(`GET ${allowed.github}`));
    const audit = await client.query("SELECT * FROM audit_log WHERE action='vault.read'");
    expect(audit).toHaveLength(3);
    for (const [name, provider] of [
      ["cloudflare_master", "cloudflare"],
      ["ANTHROPIC_API_KEY", "anthropic"],
    ] as const) {
      const key = await request("POST", "secrets", { name, type: "api_key", access: { ade: true }, value: sentinel });
      expect(key.status).toBe(201);
      const checkKey = async () =>
        (await request("POST", `connections/${provider}/check`, { secretId: key.data.id })).data.state;
      expect(await checkKey()).toBe("ok");
      expect((await request("PATCH", `secrets/${key.data.id}`, { version: 1, value: `${sentinel}2` })).status).toBe(
        200,
      );
      expect(await checkKey()).toBe("invalid");
      expect((await request("DELETE", `secrets/${key.data.id}`)).status).toBe(204);
      expect(await checkKey()).toBe("absent");
      expect(calls.slice(-2)).toEqual(Array(2).fill(`GET ${allowed[provider]}`));
    }
    expect(JSON.stringify([audit, logs.lines])).not.toContain(sentinel);
  } finally {
    logs.restore();
    await client.close();
  }
}, 60000);
