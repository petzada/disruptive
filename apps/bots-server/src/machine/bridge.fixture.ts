/**
 * Lado da API para o teste de integração da ponte (#337), num processo próprio: o `MachineChannel` dono dos turnos e
 * a ponte em `<controle>.channel`, como em `src/main.ts`. Comandos chegam por stdin (uma linha JSON cada) e tudo o
 * que o canal viu sai por stdout, também uma linha JSON por evento. Nunca usado em produção.
 */
import { createInterface } from "node:readline";

import { bridgePaths, serveChannelBridge } from "./bridge.ts";
import { type BrowserCommand, MachineChannel, type StartRun } from "./channel.ts";

const control = process.argv[2];
if (!control) process.exit(2);

const out = (event: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(event)}\n`);

const channel = new MachineChannel({
  // A decisão de ferramenta é da API: `echo` é permitida com resultado, `browser.*` roda no runner, o resto é negado.
  decideTool: (call) => {
    out({ evt: "tool", botId: call.botId, runId: call.runId, callId: call.callId, name: call.name });
    if (call.name === "echo") return { outcome: "allowed", result: { echoed: call.args } };
    if (call.name.startsWith("browser.")) return { outcome: "allowed", executeLocally: true };
    return { outcome: "denied" };
  },
});
channel.subscribe((event) => out({ evt: "channel", event }));
channel.onControl((botId, frame) => out({ evt: "control", botId, frame }));

const bridge = await serveChannelBridge({ channel, ...bridgePaths(control) });

type Command =
  | { id: number; cmd: "start"; botId: string; run: StartRun }
  | { id: number; cmd: "message"; botId: string; runId: string; sessionId: string; messageId: string; text: string }
  | { id: number; cmd: "browser"; botId: string; command: BrowserCommand }
  | { id: number; cmd: "connected" };

createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line) as Command;
  switch (command.cmd) {
    case "start":
      out({ evt: "res", id: command.id, value: channel.startRun(command.botId, command.run) });
      return;
    case "message":
      out({
        evt: "res",
        id: command.id,
        value: channel.message(command.botId, command.runId, command.sessionId, command.messageId, command.text),
      });
      return;
    case "browser":
      out({ evt: "res", id: command.id, value: channel.sendControl(command.botId, command.command) });
      return;
    case "connected":
      out({ evt: "res", id: command.id, value: bridge.connected() });
      return;
  }
});

out({ evt: "listening" });
