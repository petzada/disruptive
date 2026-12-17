/**
 * Servidores de e-mail simulados para os testes do adaptador (spec M4-02 §Testes obrigatórios 3 e 5; issue #286).
 *
 * - Certificado sintético gerado na hora (EC P-256, autoassinado, válido por um dia), sem chave privada no repositório.
 * - IMAP com TLS implícito, SMTP na 465 (TLS implícito) e na 587 (STARTTLS), falando só o necessário para login,
 *   `LIST`, `EXAMINE`, `AUTH` e `QUIT`. Cada um grava os comandos recebidos.
 * - Proxy de saída falso (`CONNECT host:porta`) que liga o endereço público "resolvido" ao servidor local, como o
 *   `egress-server`: o teste vê para onde a conexão foi pedida.
 */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

// ---------------------------------------------------------------------------------------------------------------
// Certificado X.509 mínimo em DER

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function tlv(tag: number, content: Uint8Array): Uint8Array {
  const n = content.length;
  const length =
    n < 0x80
      ? [n]
      : n < 0x100
        ? [0x81, n]
        : n < 0x10000
          ? [0x82, n >> 8, n & 0xff]
          : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  return concat([Uint8Array.from([tag, ...length]), content]);
}

const seq = (...parts: Uint8Array[]) => tlv(0x30, concat(parts));
const set = (...parts: Uint8Array[]) => tlv(0x31, concat(parts));
const utf8 = (text: string) => tlv(0x0c, new TextEncoder().encode(text));

function oid(dotted: string): Uint8Array {
  const [a = 0, b = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [a * 40 + b];
  for (const value of rest) {
    const chunk = [value & 0x7f];
    for (let v = value >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Uint8Array.from(bytes));
}

function utcTime(date: Date): Uint8Array {
  const pad = (n: number) => String(n).padStart(2, "0");
  const text = `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(
    date.getUTCHours(),
  )}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return tlv(0x17, new TextEncoder().encode(text));
}

const ECDSA_SHA256 = "1.2.840.10045.4.3.2";

export interface TestCertificate {
  /** Certificado (PEM): também é a CA que o cliente aceita nos testes. */
  cert: string;
  key: string;
}

/** Certificado autoassinado para os nomes dados (SAN), gerado na hora. */
export function makeTestCertificate(names: string[]): TestCertificate {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = new Uint8Array(publicKey.export({ type: "spki", format: "der" }));
  const name = seq(set(seq(oid("2.5.4.3"), utf8("disruptive teste"))));
  const serial = randomBytes(8);
  serial[0] = (serial[0] ?? 0) & 0x7f;
  const now = Date.now();
  const san = seq(...names.map((n) => tlv(0x82, new TextEncoder().encode(n))));
  const extensions = tlv(
    0xa3,
    seq(
      seq(oid("2.5.29.17"), tlv(0x04, san)),
      seq(oid("2.5.29.19"), tlv(0x01, Uint8Array.from([0xff])), tlv(0x04, seq(tlv(0x01, Uint8Array.from([0xff]))))),
    ),
  );
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Uint8Array.from([2]))),
    tlv(0x02, Uint8Array.from([0x01, ...serial])),
    seq(oid(ECDSA_SHA256)),
    name,
    seq(utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 86_400_000))),
    name,
    spki,
    extensions,
  );
  const signature = new Uint8Array(sign("sha256", tbs, privateKey));
  const der = seq(tbs, seq(oid(ECDSA_SHA256)), tlv(0x03, concat([Uint8Array.from([0]), signature])));
  const base64 = Buffer.from(der)
    .toString("base64")
    .replace(/(.{64})/g, "$1\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${base64.trim()}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Servidores

export interface FakeServer {
  port: number;
  /** Comandos recebidos, em ordem (o de login com a senha trocada por `***`). */
  commands: string[];
  close(): Promise<void>;
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
}

function closer(server: net.Server, sockets: Set<net.Socket>) {
  return () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
}

/** Lê linhas terminadas em CRLF de um socket. */
function lines(socket: net.Socket, onLine: (line: string) => void) {
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (let at = buffer.indexOf("\r\n"); at >= 0; at = buffer.indexOf("\r\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      onLine(line);
    }
  });
}

export interface FakeImapOptions {
  certificate: TestCertificate;
  password: string;
  /** Aceita a conexão TLS e nunca manda a saudação (prazo esgotado). */
  silent?: boolean;
}

/** IMAP com TLS implícito: `CAPABILITY`, `LOGIN`, `LIST`, `EXAMINE` e `LOGOUT`. `SELECT` é recusado e gravado. */
export async function startFakeImap(options: FakeImapOptions): Promise<FakeServer> {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = tls.createServer({ key: options.certificate.key, cert: options.certificate.cert }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    if (options.silent) return;
    const write = (text: string) => socket.write(`${text}\r\n`);
    write("* OK servidor simulado pronto");
    lines(socket, (line) => {
      const [tag = "", rawCommand = ""] = line.split(" ");
      const command = rawCommand.toUpperCase();
      commands.push(command === "LOGIN" ? `${tag} LOGIN ***` : line);
      if (command === "CAPABILITY") {
        write("* CAPABILITY IMAP4rev1");
        write(`${tag} OK CAPABILITY concluído`);
      } else if (command === "LOGIN") {
        if (line.includes(options.password)) write(`${tag} OK [CAPABILITY IMAP4rev1] entrou`);
        else write(`${tag} NO [AUTHENTICATIONFAILED] credenciais recusadas`);
      } else if (command === "LIST") {
        write('* LIST (\\HasNoChildren) "/" INBOX');
        write(`${tag} OK LIST concluído`);
      } else if (command === "EXAMINE") {
        write("* 3 EXISTS");
        write("* 0 RECENT");
        write("* OK [UIDVALIDITY 42] UIDs válidos");
        write("* OK [UIDNEXT 4] próximo UID");
        write("* FLAGS (\\Seen \\Flagged)");
        write(`${tag} OK [READ-ONLY] EXAMINE concluído`);
      } else if (command === "LOGOUT") {
        write("* BYE até logo");
        write(`${tag} OK LOGOUT concluído`);
        socket.end();
      } else {
        write(`${tag} BAD comando não suportado`);
      }
    });
  });
  const port = await listen(server);
  return { port, commands, close: closer(server, sockets) };
}

export interface FakeSmtpOptions {
  certificate: TestCertificate;
  password: string;
  /** `implicit`: TLS desde o início (465). `starttls`: texto puro com STARTTLS (587). `plain`: sem STARTTLS. */
  mode: "implicit" | "starttls" | "plain";
}

/** SMTP: `EHLO`, `STARTTLS`, `AUTH PLAIN`/`AUTH LOGIN` e `QUIT`. */
export async function startFakeSmtp(options: FakeSmtpOptions): Promise<FakeServer> {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const tlsOptions = { key: options.certificate.key, cert: options.certificate.cert };

  const serve = (socket: net.Socket, secured: boolean) => {
    const write = (text: string) => socket.write(`${text}\r\n`);
    let loginUser: string | null = null;
    let awaiting: "user" | "pass" | null = null;
    const authResult = (password: string) => {
      if (password === options.password) write("235 2.7.0 autenticado");
      else write("535 5.7.8 credenciais recusadas");
    };
    lines(socket, (line) => {
      if (awaiting) {
        commands.push("AUTH-DATA ***");
        const value = Buffer.from(line, "base64").toString("utf8");
        if (awaiting === "user") {
          loginUser = value;
          awaiting = "pass";
          write("334 UGFzc3dvcmQ6");
        } else {
          awaiting = null;
          authResult(loginUser !== null ? value : "");
        }
        return;
      }
      const [verb = ""] = line.split(" ");
      const command = verb.toUpperCase();
      commands.push(command === "AUTH" ? line.split(" ").slice(0, 2).join(" ") : line);
      if (command === "EHLO" || command === "HELO") {
        const offerStartTls = options.mode === "starttls" && !secured;
        socket.write(
          `250-smtp.servico.com\r\n${offerStartTls ? "250-STARTTLS\r\n" : ""}250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n`,
        );
      } else if (command === "STARTTLS" && options.mode === "starttls" && !secured) {
        write("220 2.0.0 pode começar o TLS");
        socket.removeAllListeners("data");
        const upgraded = new tls.TLSSocket(socket, { isServer: true, ...tlsOptions });
        upgraded.on("error", () => {});
        serve(upgraded, true);
      } else if (command === "AUTH") {
        const [, mechanism = "", initial] = line.split(" ");
        if (mechanism.toUpperCase() === "PLAIN") {
          if (initial) {
            const [, , password = ""] = Buffer.from(initial, "base64").toString("utf8").split("\u0000");
            authResult(password);
          } else {
            write("334 ");
            awaiting = "pass";
            loginUser = "";
          }
        } else if (mechanism.toUpperCase() === "LOGIN") {
          awaiting = "user";
          write("334 VXNlcm5hbWU6");
        } else {
          write("504 mecanismo não suportado");
        }
      } else if (command === "QUIT") {
        write("221 2.0.0 até logo");
        socket.end();
      } else if (command === "NOOP" || command === "RSET") {
        write("250 ok");
      } else {
        write("502 comando não suportado");
      }
    });
    if (!secured || options.mode === "implicit") write("220 smtp.servico.com ESMTP simulado");
  };

  const onSocket = (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    serve(socket, options.mode === "implicit");
  };
  const server = options.mode === "implicit" ? tls.createServer(tlsOptions, onSocket) : net.createServer(onSocket);
  const port = await listen(server);
  return { port, commands, close: closer(server, sockets) };
}

export interface FakeProxy {
  url: string;
  /** Destinos pedidos (`CONNECT host:porta`), em ordem. */
  targets: string[];
  /** Liga um destino (`endereço:porta`) a uma porta local. Destino sem ligação: 403, como o `egress-server`. */
  route(target: string, localPort: number): void;
  close(): Promise<void>;
}

/** Proxy `CONNECT` falso: o papel do `egress-server` nos testes. */
export async function startFakeProxy(): Promise<FakeProxy> {
  const targets: string[] = [];
  const routes = new Map<string, number>();
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => {});
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.removeListener("data", onData);
      const request = head.subarray(0, end).toString("latin1");
      const rest = head.subarray(end + 4);
      const match = /^CONNECT (\S+) HTTP\/1\.[01]/.exec(request);
      const target = match?.[1] ?? "";
      targets.push(target);
      const port = routes.get(target);
      if (!port) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = net.connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        if (rest.length) upstream.write(rest);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      sockets.add(upstream);
      upstream.on("close", () => {
        sockets.delete(upstream);
        client.destroy();
      });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
    };
    client.on("data", onData);
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    targets,
    route: (target, localPort) => routes.set(target, localPort),
    close: closer(server, sockets),
  };
}
