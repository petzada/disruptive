// Fixture do teste de integração do proxy de saída (não vai para produção). Escuta:
//   - TCP 8080: HTTP mínimo. "/" responde "fixture-ok"; "/redirect?to=<url>" responde 302 para <url>;
//   - UDP 5353 e, com FIXTURE_DNS=1, UDP 53: registra no log cada datagrama recebido ("udp-hit <porta>"), sem responder.
// O log nunca leva endereços.
import { createServer } from "node:net";

const server = createServer((socket) => {
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("latin1");
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const path = buffer.slice(0, end).split(" ")[1] ?? "/";
    console.log("http-hit");
    const url = new URL(path, "http://fixture");
    if (url.pathname === "/redirect") {
      const to = url.searchParams.get("to") ?? "/";
      socket.end(`HTTP/1.1 302 Found\r\nLocation: ${to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    const body = "fixture-ok";
    socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  });
  socket.on("error", () => socket.destroy());
});
server.listen(8080, "0.0.0.0");

const udpPorts = process.env.FIXTURE_DNS === "1" ? [5353, 53] : [5353];
for (const port of udpPorts) {
  await Bun.udpSocket({
    port,
    socket: {
      data() {
        console.log(`udp-hit ${port}`);
      },
    },
  });
}
console.log("fixture pronta");
