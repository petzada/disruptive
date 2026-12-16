import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, writeSync } from "node:fs";

const purposes = ["github_token", "api_key", "oauth", "env_bundle", "custom"];
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const refused = { error: "unavailable" } as const;

function masterKey(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.size !== 32 ||
      info.nlink !== 1 ||
      (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600))
    )
      throw new Error();
    const key = readFileSync(fd);
    if (key.length !== 32) throw new Error();
    return key;
  } finally {
    closeSync(fd);
  }
}

function decode(part: string | undefined) {
  if (!part) throw new Error();
  const bytes = Buffer.from(part, "base64url");
  if (bytes.toString("base64url") !== part) throw new Error();
  return bytes;
}

function transform(op: string, key: Buffer, aad: Buffer, data: string) {
  if (op === "seal") {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
    return ["v1", ...[nonce, ciphertext, cipher.getAuthTag()].map((b) => b.toString("base64url"))].join(".");
  }
  const parts = data.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") throw new Error();
  const nonce = decode(parts[1]);
  const tag = decode(parts[3]);
  if (nonce.length !== 12 || tag.length !== 16) throw new Error();
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(decode(parts[2])), decipher.final()]).toString("utf8");
}

// O caminho só é injetado pelos testes. O protocolo nunca aceita caminhos nem material de chave.
export function handle(line: string, path = "/etc/disruptive/master.key") {
  try {
    const request = JSON.parse(line);
    const { op, id, purpose, data } = request;
    if (
      Object.keys(request).length !== 4 ||
      (op !== "seal" && op !== "open") ||
      typeof id !== "string" ||
      !uuid.test(id) ||
      !purposes.includes(purpose) ||
      typeof data !== "string" ||
      !data ||
      (op === "seal" && Buffer.byteLength(data) > 512 * 1024) ||
      Buffer.from(data).toString() !== data
    )
      return refused;
    const master = masterKey(path);
    try {
      const key = Buffer.from(hkdfSync("sha256", master, "disruptive", `vault/${purpose}/v1`, 32));
      try {
        return { data: transform(op, key, Buffer.from(id), data) };
      } finally {
        key.fill(0);
      }
    } finally {
      master.fill(0);
    }
  } catch {
    return refused;
  }
}

// Accept=yes entrega uma conexão nos descritores 0 e 1. O systemd limita a duração do processo.
function transfer(operation: () => number) {
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      Bun.sleepSync(5);
    }
  }
}

function readRequest(path?: string) {
  const buffer = Buffer.alloc(1024 * 1024);
  let size = 0;
  while (size < buffer.length) {
    const count = transfer(() => readSync(0, buffer, size, buffer.length - size, null));
    if (!count) break;
    size += count;
    if (buffer.subarray(size - count, size).includes(10)) {
      return handle(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)), path);
    }
  }
  return refused;
}

export function run(path?: string) {
  let response: ReturnType<typeof handle> = refused;
  try {
    response = readRequest(path);
  } catch {
    // Entrada inválida ou conexão interrompida.
  }
  const output = Buffer.from(`${JSON.stringify(response)}\n`);
  let offset = 0;
  while (offset < output.length) {
    const count = transfer(() => writeSync(1, output, offset, output.length - offset));
    if (!count) break;
    offset += count;
  }
}

if (import.meta.main) run();
