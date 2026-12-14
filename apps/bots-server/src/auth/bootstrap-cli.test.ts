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

  const run = (lines: string[], tty: boolean, env: Record<string, string> = ENV) =>
    runBootstrapOwner({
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
});
