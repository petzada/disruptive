/** Healthcheck do container: conecta por TCP na porta do proxy, no loopback. Sai com 0 se aceitou. */
import { connect } from "node:net";

const port = Number(process.env.EGRESS_PORT ?? "3128");
const socket = connect({ host: "127.0.0.1", port });
const timer = setTimeout(() => process.exit(1), 2_000);
socket.once("connect", () => {
  clearTimeout(timer);
  socket.destroy();
  process.exit(0);
});
socket.once("error", () => process.exit(1));
