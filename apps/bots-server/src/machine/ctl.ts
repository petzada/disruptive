/**
 * `bun ctl.js <start|stop|revoke|status> <botId>`: talks to the machine entry's local control socket, inside its
 * container (`docker exec`). Prints the JSON answer; exit 0 when ok, 1 otherwise.
 */
import { CONTROL_PATH } from "./control.ts";

const [op, botId] = process.argv.slice(2);
const socketPath = process.env.MACHINE_CONTROL_SOCKET?.trim() || "/run/machine/control.sock";
try {
  const res = await fetch(`http://machine${CONTROL_PATH}`, {
    unix: socketPath,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op, botId }),
  } as RequestInit);
  const text = await res.text();
  console.log(text);
  process.exit(res.ok ? 0 : 1);
} catch {
  console.log(JSON.stringify({ ok: false, code: "control_unreachable" }));
  process.exit(1);
}
