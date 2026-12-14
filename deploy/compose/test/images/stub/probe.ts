// Cliente de teste para conexões TCP: bun probe.ts <host> <porta>
// Sai com 0 se conectou, 10 se não conectou (recusa, tempo esgotado ou nome que não resolve).
// Qualquer outro código é erro do próprio teste. Nunca imprime o destino.
const [host, portText] = process.argv.slice(2);
const port = Number(portText);
if (!host || !Number.isInteger(port) || port <= 0) {
  console.error("uso: bun probe.ts <host> <porta>");
  process.exit(2);
}

const UNREACHABLE = 10;
const timer = setTimeout(() => process.exit(UNREACHABLE), 3000);

try {
  const socket = await Bun.connect({
    hostname: host,
    port,
    socket: {
      data() {},
      error() {
        process.exit(UNREACHABLE);
      },
      connectError() {
        process.exit(UNREACHABLE);
      },
    },
  });
  clearTimeout(timer);
  socket.end();
  process.exit(0);
} catch {
  process.exit(UNREACHABLE);
}
