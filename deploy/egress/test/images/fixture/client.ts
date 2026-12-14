// Cliente do teste de integração do proxy de saída (não vai para produção). Roda dentro do container de um "bot".
//   bun client.ts get <proxy host:porta> <url>        imprime a linha de status
//   bun client.ts follow <proxy host:porta> <url>     segue um 3xx pelo proxy e imprime a linha de status final
//   bun client.ts connect <proxy host:porta> <h:p>    imprime a resposta ao CONNECT e, se 200, a do pedido no túnel
//   bun client.ts tcp <host> <porta>                  conexão direta, sem proxy
//   bun client.ts udp <host> <porta>                  manda datagramas, sem esperar resposta
//   bun client.ts dns <nome>                          resolve pelo resolvedor do container
// Sai com 0 quando fez o que pediu, 10 quando não alcançou (recusa, prazo ou nome que não resolve), 2 em uso errado.
// Nunca imprime endereços.

import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { connect, type Socket } from "node:net";

const UNREACHABLE = 10;
const [command = "", a = "", b = ""] = process.argv.slice(2);

function proxyOf(value: string): { host: string; port: number } {
  const i = value.lastIndexOf(":");
  return { host: value.slice(0, i), port: Number(value.slice(i + 1)) };
}

function open(host: string, port: number): Promise<Socket> {
  return new Promise((ok, fail) => {
    const socket = connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      fail(new Error("timeout"));
    }, 3_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      ok(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      fail(error);
    });
  });
}

/** Lê até a conexão fechar ou até `until` aceitar o que chegou. */
function read(socket: Socket, until: (text: string) => boolean = () => false): Promise<string> {
  return new Promise((ok) => {
    let text = "";
    const timer = setTimeout(() => finish(), 5_000);
    const finish = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      ok(text);
    };
    const onData = (chunk: Buffer) => {
      text += chunk.toString("latin1");
      if (until(text)) finish();
    };
    socket.on("data", onData);
    socket.once("close", finish);
    socket.once("error", finish);
  });
}

async function viaProxy(proxy: string, url: string): Promise<string> {
  const p = proxyOf(proxy);
  const socket = await open(p.host, p.port);
  socket.write(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n\r\n`);
  const response = await read(socket);
  socket.destroy();
  return response;
}

const statusLine = (response: string) => response.split("\r\n")[0] || "(sem resposta)";

async function main(): Promise<number> {
  switch (command) {
    case "get": {
      console.log(statusLine(await viaProxy(a, b)));
      return 0;
    }
    case "follow": {
      let url = b;
      for (let hop = 0; hop < 3; hop++) {
        const response = await viaProxy(a, url);
        const location = /\r\nlocation:\s*(\S+)/i.exec(response)?.[1];
        const code = Number(statusLine(response).split(" ")[1]);
        if (code < 300 || code >= 400 || !location) {
          console.log(statusLine(response));
          return 0;
        }
        console.log(`redirect ${code}`);
        url = new URL(location, url).toString();
      }
      console.log("redirecionamentos demais");
      return 0;
    }
    case "connect": {
      const p = proxyOf(a);
      const socket = await open(p.host, p.port);
      socket.write(`CONNECT ${b} HTTP/1.1\r\nHost: ${b}\r\n\r\n`);
      const head = await read(socket, (t) => t.includes("\r\n\r\n"));
      console.log(statusLine(head));
      if (statusLine(head).includes(" 200 ")) {
        socket.write("GET / HTTP/1.1\r\nHost: fixture\r\nConnection: close\r\n\r\n");
        console.log(`tunnel ${statusLine(await read(socket))}`);
      }
      socket.destroy();
      return 0;
    }
    case "tcp": {
      const socket = await open(a, Number(b));
      socket.destroy();
      return 0;
    }
    case "udp": {
      const socket = createSocket(a.includes(":") ? "udp6" : "udp4");
      for (let i = 0; i < 3; i++) {
        await new Promise<void>((ok) => socket.send("udp-probe", Number(b), a, () => ok()));
      }
      socket.close();
      return 0;
    }
    case "dns": {
      await Promise.race([
        lookup(a, { all: true }),
        new Promise((_, fail) => setTimeout(() => fail(new Error("timeout")), 5_000)),
      ]);
      return 0;
    }
    default:
      console.error("uso: bun client.ts get|follow|connect|tcp|udp|dns ...");
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  () => process.exit(UNREACHABLE),
);
