import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vaultClient } from "../../apps/bots-server/src/vault/client.ts";
import { handle } from "./host.ts";

const id = randomUUID();
const sentinel = "sentinela-confidencial\n🔏";
const refused = { error: "unavailable" } as const;
let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vault-"));
  path = join(dir, "master.key");
  writeFileSync(path, randomBytes(32), { mode: 0o600 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function request(op: string, data: string, override = {}) {
  return handle(JSON.stringify({ op, data, id, purpose: "custom", ...override }), path);
}
function seal() {
  const result = request("seal", sentinel);
  if (!("data" in result)) throw new Error("seal failed");
  return result.data;
}

test("ida e volta com nonce novo e autenticação do id, propósito e chave", () => {
  const box = seal();
  expect(box).not.toContain(sentinel);
  expect(box.split(".")[1]).not.toBe(seal().split(".")[1]);
  expect(request("open", box)).toEqual({ data: sentinel });
  expect(request("open", box, { id: randomUUID() })).toEqual(refused);
  expect(request("open", box, { purpose: "oauth" })).toEqual(refused);
  writeFileSync(path, randomBytes(32));
  expect(request("open", box)).toEqual(refused);
});

test("recusa versão desconhecida, nonce, conteúdo ou tag adulterados e tag truncada", () => {
  const box = seal();
  expect(request("open", box.replace("v1.", "v2."))).toEqual(refused);
  for (const index of [1, 2, 3]) {
    const parts = box.split(".");
    const bytes = Buffer.from(parts[index] ?? "", "base64url");
    bytes[0] = bytes.readUInt8(0) ^ 1;
    parts[index] = bytes.toString("base64url");
    expect(request("open", parts.join("."))).toEqual(refused);
  }
  expect(request("open", box.slice(0, -6))).toEqual(refused);
});

test("sem chave válida não abre, não sela e não regenera", () => {
  const box = seal();
  if (process.platform !== "win32") {
    chmodSync(path, 0o644);
    expect(request("open", box)).toEqual(refused);
    chmodSync(path, 0o600);
  }
  writeFileSync(path, randomBytes(31));
  expect(request("seal", sentinel)).toEqual(refused);
  rmSync(path);
  expect(request("open", box)).toEqual(refused);
  expect(request("seal", sentinel)).toEqual(refused);
  expect(existsSync(path)).toBe(false);
});

test("socket restrito, sem sentinela em erro ou log", async () => {
  const address = process.platform === "win32" ? `\\\\.\\pipe\\vault-${randomUUID()}` : join(dir, "vault.sock");
  const server = createServer((socket) => {
    let line = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      line += chunk;
      if (!line.includes("\n")) return;
      const result = Bun.spawnSync(
        [process.execPath, "-e", 'import { run } from "./host.ts"; run(process.argv.at(-1))', path],
        {
          cwd: import.meta.dir,
          stdin: Buffer.from(line),
          timeout: 3000,
        },
      );
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      socket.end(result.stdout);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(address, resolve);
  });
  const logs = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")];
  try {
    const call = vaultClient(address);
    const box = await call("seal", id, "api_key", sentinel);
    expect(await call("open", id, "api_key", box)).toBe(sentinel);
    await expect(call("open", id, "custom", sentinel)).rejects.toThrow(/^vault_unavailable$/);
    expect(request("list", sentinel)).toEqual(refused);
    expect(request("seal", sentinel, { path })).toEqual(refused);
    expect(request("seal", sentinel, { purpose: "unknown" })).toEqual(refused);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  } finally {
    for (const log of logs) log.mockRestore();
    server.close();
  }
});

test("processo do host recusa operação desconhecida sem ecoar a entrada", () => {
  const result = Bun.spawnSync([process.execPath, "--no-install", "host.ts"], {
    cwd: import.meta.dir,
    stdin: Buffer.from(`${JSON.stringify({ op: "list", id, purpose: "custom", data: sentinel })}\n`),
    timeout: 5000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.toString()).toBe("");
  expect(JSON.parse(result.stdout.toString())).toEqual(refused);
});

const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : Bun.which("bash");
test.skipIf(!bash || !existsSync(bash))(
  "fixa a imagem por digest, verifica o runtime antes de reutilizar e resolve o grupo do socket",
  () => {
    if (!bash) throw new Error("bash indisponível");
    const result = Bun.spawnSync([bash, "test-install.sh"], { cwd: import.meta.dir, stderr: "inherit" });
    expect(result.exitCode).toBe(0);
  },
  // O script de shell leva ~1 s sozinho, mas passa de 5 s com o check completo em paralelo no Windows.
  30_000,
);
