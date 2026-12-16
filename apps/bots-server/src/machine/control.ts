/**
 * Local control of the machine entry, on a Unix socket inside its own container (tmpfs, never on a network):
 * `POST /v1/control` with `{op, botId}`, op = start | stop | revoke | status | claude.status. It is how the operator and the
 * integration test drive bots until the bots API (M2-04) calls the supervisor in-process.
 */
import type { ConnectionState } from "./contracts.ts";
import type { BotStatus, MachineSupervisor } from "./supervisor.ts";
import { SupervisorError } from "./supervisor.ts";

export const CONTROL_PATH = "/v1/control";
const OPS = new Set(["start", "stop", "revoke", "status", "claude.status"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ControlResponse = { ok: true; bot: BotStatus } | { ok: false; code: string };

const reply = (body: ControlResponse, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function createControlHandler(
  supervisor: MachineSupervisor,
  check?: (instanceId: string) => Promise<ConnectionState>,
): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method !== "POST" || new URL(req.url).pathname !== CONTROL_PATH)
      return reply({ ok: false, code: "not_found" }, 404);
    let body: unknown;
    try {
      body = JSON.parse(await req.text());
    } catch {
      return reply({ ok: false, code: "invalid_input" }, 400);
    }
    const input = body as { op?: unknown; botId?: unknown };
    const keys = typeof body === "object" && body !== null ? Object.keys(body) : [];
    if (
      keys.length !== 2 ||
      typeof input.op !== "string" ||
      !OPS.has(input.op) ||
      typeof input.botId !== "string" ||
      !UUID.test(input.botId)
    )
      return reply({ ok: false, code: "invalid_input" }, 400);
    try {
      const botId = input.botId;
      if (input.op === "claude.status") {
        const { instanceId } = supervisor.status(botId);
        return Response.json({ state: instanceId && check ? await check(instanceId) : "unavailable" });
      }
      const bot =
        input.op === "start"
          ? await supervisor.start(botId)
          : input.op === "stop"
            ? await supervisor.stop(botId)
            : input.op === "revoke"
              ? await supervisor.revoke(botId)
              : supervisor.status(botId);
      return reply({ ok: true, bot });
    } catch (error) {
      return reply({ ok: false, code: error instanceof SupervisorError ? error.code : "unavailable" }, 503);
    }
  };
}
