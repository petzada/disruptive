import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { SqlClient } from "../db/client.ts";
import { testHasher } from "../testing/hasher.ts";
import { createPgliteClient } from "../testing/pglite.ts";
import { EXIT, runBootstrapOwner } from "./bootstrap-cli.ts";

const ENV = { DATABASE_URL: "postgres://app:segredo-do-banco@db/disruptive" };

class FakeStdin extends EventEmitter {
  constructor(readonly isTTY: boolean) {
    super();
  }
  setRawMode() {
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
}

/** Stdin que entrega cada linha só quando pedida, como um terminal. */
function stdinWith(lines: string[], tty: boolean) {
  const stdin = new FakeStdin(tty);
  const queue = [...lines];
  stdin.resume = () => {
    const next = queue.shift();
    if (next !== undefined) queueMicrotask(() => stdin.emit("data", Buffer.from(`${next}${tty ? "\r" : "\n"}`)));
    else if (!tty) queueMicrotask(() => stdin.emit("end"));
    return stdin;
  };
  return stdin;
}

describe("comando bootstrap-owner", () => {
  let client: SqlClient;
  let written: string[];

  beforeEach(async () => {
    ({ client } = await createPgliteClient());
    written = [];
  });
  afterEach(async () => {
    await client.close().catch(() => {});
  });

  const run = (lines: string[], tty: boolean, env: Record<string, string> = ENV, args: string[] = []) =>
    runBootstrapOwner({
      args,
      env,
      stdin: stdinWith(lines, tty),
      stderr: { write: (t: string) => written.push(t) },
      // O comando fecha o cliente no fim; o teste continua usando o mesmo banco.
      connect: () => ({ ...client, close: async () => {} }),
      hasher: testHasher,
    });
  const owners = async () => (await client.query("SELECT 1 FROM member")).length;

  test("no terminal, confirma e-mail e senha e cria o dono", async () => {
    const code = await run(["dono@exemplo.test", "dono@exemplo.test", "senha-sintetica-1", "senha-sintetica-1"], true);
    expect(code).toBe(EXIT.created);
    expect(await owners()).toBe(1);
    const out = written.join("");
    for (const secret of ["dono@exemplo.test", "senha-sintetica-1", "segredo-do-banco"])
      expect(out).not.toContain(secret);
  });

  test("confirmação diferente não cria nada", async () => {
    expect(await run(["dono@exemplo.test", "outro@exemplo.test"], true)).toBe(EXIT.invalid);
    expect(await run(["dono@exemplo.test", "dono@exemplo.test", "senha-sintetica-1", "senha-sintetica-2"], true)).toBe(
      EXIT.invalid,
    );
    expect(await owners()).toBe(0);
  });

  test("entrada inválida, curta ou vazia sai com 2 sem criar nada", async () => {
    expect(await run(["sem-arroba"], false)).toBe(EXIT.invalid);
    expect(await run(["dono@exemplo.test", "curta"], false)).toBe(EXIT.invalid);
    expect(await run([], false)).toBe(EXIT.invalid);
    expect(await owners()).toBe(0);
    expect(written.join("")).not.toContain("curta");
  });

  test("repetir sai com 3 e não altera a credencial", async () => {
    expect(await run(["dono@exemplo.test", "senha-sintetica-1"], false)).toBe(EXIT.created);
    const before = await client.query("SELECT * FROM member_credential");
    expect(await run(["outro@exemplo.test", "outra-senha-sintetica"], false)).toBe(EXIT.exists);
    expect(await client.query("SELECT * FROM member_credential")).toEqual(before);
  });

  test("banco com vários workspaces sai com 1 antes de ler a entrada, mesmo com dono", async () => {
    expect(await run(["dono@exemplo.test", "senha-sintetica-1"], false)).toBe(EXIT.created);
    await client.query("INSERT INTO workspace (name) VALUES ('Intruso')");
    const before = await client.query("SELECT * FROM member_credential");
    written = [];
    const stdin = new FakeStdin(true);
    let resumed = 0;
    stdin.resume = () => {
      resumed++;
      return stdin;
    };
    const code = await runBootstrapOwner({
      env: ENV,
      stdin,
      stderr: { write: (t: string) => written.push(t) },
      connect: () => ({ ...client, close: async () => {} }),
      hasher: testHasher,
    });
    expect(code).toBe(EXIT.failed);
    expect(resumed).toBe(0);
    expect(written.join("")).not.toContain("E-mail");
    expect(written.join("")).toContain("mais de um workspace");
    expect(await client.query("SELECT * FROM member_credential")).toEqual(before);
  });

  test("TTY sem modo raw é recusado em vez de ecoar a senha", async () => {
    const stdin = new FakeStdin(true) as FakeStdin & { setRawMode?: unknown };
    Object.defineProperty(stdin, "setRawMode", { value: undefined });
    let resumed = 0;
    stdin.resume = () => {
      resumed++;
      return stdin;
    };
    const code = await runBootstrapOwner({
      env: ENV,
      stdin,
      stderr: { write: (t: string) => written.push(t) },
      connect: () => ({ ...client, close: async () => {} }),
      hasher: testHasher,
    });
    expect(code).toBe(EXIT.invalid);
    expect(resumed).toBe(0);
    expect(written.join("")).not.toContain("E-mail do dono");
    expect(await owners()).toBe(0);
  });

  test("configuração inválida sai com 1 sem repetir a URL", async () => {
    expect(await run([], false, { DATABASE_URL: "mysql://app:segredo-do-banco@db/x" })).toBe(EXIT.failed);
    expect(written.join("")).not.toContain("segredo-do-banco");
  });

  describe("--reset (#351)", () => {
    const NEW_PASSWORD = "nova-senha-sintetica-9";
    const reset = (lines: string[], tty: boolean) => run(lines, tty, ENV, ["--reset"]);

    /** Dono criado, com duas sessões web abertas, uma já encerrada e um aparelho pareado. */
    async function seeded() {
      expect(await run(["dono@exemplo.test", "senha-sintetica-1"], false)).toBe(EXIT.created);
      const [owner] = await client.query<{ id: string; workspace_id: string }>("SELECT id, workspace_id FROM member");
      if (owner === undefined) throw new Error("sem dono");
      for (const [n, revoked] of [
        [1, false],
        [2, false],
        [3, true],
      ] as const) {
        await client.query(
          `INSERT INTO web_session (workspace_id, member_id, token_hash, expires_at, revoked_at)
           VALUES ($1, $2, $3, now() + interval '1 day', ${revoked ? "now() - interval '1 hour'" : "NULL"})`,
          [owner.workspace_id, owner.id, new Uint8Array(32).fill(n)],
        );
      }
      await client.query(
        "INSERT INTO device (workspace_id, member_id, label, kind, token_hash) VALUES ($1, $2, 'Celular', 'pwa', $3)",
        [owner.workspace_id, owner.id, new Uint8Array(32).fill(9)],
      );
      written = [];
      return owner;
    }
    const passwordHash = async () =>
      (await client.query<{ password_hash: string }>("SELECT password_hash FROM member_credential"))[0]
        ?.password_hash ?? "";
    const openSessions = async () => (await client.query("SELECT 1 FROM web_session WHERE revoked_at IS NULL")).length;

    test("no terminal, confirma a nova senha, troca o hash, encerra as sessões e mantém os aparelhos", async () => {
      const owner = await seeded();
      const before = await passwordHash();
      expect(await reset([NEW_PASSWORD, NEW_PASSWORD], true)).toBe(EXIT.created);
      const after = await passwordHash();
      expect(after).not.toBe(before);
      expect(await testHasher.verify(NEW_PASSWORD, after)).toBe(true);
      expect(await testHasher.verify("senha-sintetica-1", after)).toBe(false);
      expect(await openSessions()).toBe(0);
      expect((await client.query("SELECT 1 FROM device WHERE revoked_at IS NULL")).length).toBe(1);
      const audit = await client.query<Record<string, unknown>>(
        "SELECT actor_type, actor_id, action, target, purpose, result FROM audit_log",
      );
      expect(audit).toEqual([
        {
          actor_type: "system",
          actor_id: "bootstrap-owner",
          action: "owner.password_reset",
          target: `member:${owner.id}`,
          purpose: "owner.password_reset",
          result: "succeeded",
        },
      ]);
      const out = written.join("");
      expect(out).toContain("sessões web encerradas (2)");
      for (const secret of [NEW_PASSWORD, "segredo-do-banco", "dono@exemplo.test"]) {
        expect(out).not.toContain(secret);
        expect(JSON.stringify(audit)).not.toContain(secret);
      }
    });

    test("num pipe, lê uma linha só", async () => {
      await seeded();
      expect(await reset([NEW_PASSWORD], false)).toBe(EXIT.created);
      expect(await testHasher.verify(NEW_PASSWORD, await passwordHash())).toBe(true);
    });

    test("senha curta, confirmação diferente ou entrada cancelada não mudam nada", async () => {
      await seeded();
      const before = await passwordHash();
      expect(await reset(["curta"], false)).toBe(EXIT.invalid);
      expect(await reset([NEW_PASSWORD, "outra-senha-sintetica"], true)).toBe(EXIT.invalid);
      expect(await reset([], false)).toBe(EXIT.invalid);
      expect(await passwordHash()).toBe(before);
      expect(await openSessions()).toBe(2);
      expect((await client.query("SELECT 1 FROM audit_log")).length).toBe(0);
      expect(written.join("")).not.toContain("curta");
    });

    test("sem dono sai com 4 antes de ler a entrada", async () => {
      const stdin = new FakeStdin(true);
      let resumed = 0;
      stdin.resume = () => {
        resumed++;
        return stdin;
      };
      const code = await runBootstrapOwner({
        args: ["--reset"],
        env: ENV,
        stdin,
        stderr: { write: (t: string) => written.push(t) },
        connect: () => ({ ...client, close: async () => {} }),
        hasher: testHasher,
      });
      expect(code).toBe(EXIT.noOwner);
      expect(resumed).toBe(0);
      expect(await owners()).toBe(0);
    });

    test("argumento desconhecido sai com 2 sem ecoar nem tocar no banco", async () => {
      let connected = false;
      const code = await runBootstrapOwner({
        args: ["senha-no-argumento"],
        env: ENV,
        stdin: stdinWith([], false),
        stderr: { write: (t: string) => written.push(t) },
        connect: () => {
          connected = true;
          return { ...client, close: async () => {} };
        },
        hasher: testHasher,
      });
      expect(code).toBe(EXIT.invalid);
      expect(connected).toBe(false);
      expect(written.join("")).not.toContain("senha-no-argumento");
      expect(written.join("")).toContain("--reset");
    });

    test("sem --reset, com dono, o comportamento antigo continua: sai com 3", async () => {
      await seeded();
      expect(await run([NEW_PASSWORD], false)).toBe(EXIT.exists);
      expect(await openSessions()).toBe(2);
    });
  });
});
