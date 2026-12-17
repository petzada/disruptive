// O decisor do canal na API (#337) repassa ao runner as marcas do gateway numa ferramenta permitida na hora.
import { expect, test } from "bun:test";

import type { SqlClient } from "../db/client.ts";
import { RealtimeHub } from "../events/hub.ts";
import type { GatewayDecision, ToolGateway } from "../tools/gateway.ts";
import { createApprovalService } from "./service.ts";

const call = {
  botId: "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9",
  runId: "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11",
  sessionId: "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b",
  callId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  name: "browser.open",
  args: {},
};

function decider(decision: Partial<GatewayDecision>) {
  const approvals = createApprovalService({ sql: {} as SqlClient, hub: new RealtimeHub() });
  approvals.attachGateway({
    evaluate: async () => ({ status: "allowed", outcome: "allowed", ...decision }) as GatewayDecision,
  } as unknown as ToolGateway);
  return approvals.asToolDecider();
}

test("execução local do browser chega ao runner", async () => {
  expect(await decider({ executeLocally: true })(call)).toEqual({ outcome: "allowed", executeLocally: true });
});

test("conteúdo externo segue marcado como dado, com a origem", async () => {
  expect(await decider({ result: { text: "x" }, untrusted: true, source: "web" })(call)).toEqual({
    outcome: "allowed",
    result: { text: "x" },
    untrusted: true,
    source: "web",
  });
});

test("sem marcas, o resultado sai como antes", async () => {
  expect(await decider({ result: 1 })(call)).toEqual({ outcome: "allowed", result: 1 });
  expect(await decider({})(call)).toEqual({ outcome: "allowed" });
});
