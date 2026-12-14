// Supervisor da entrada de máquina (#163): concorrência, revogação, reconciliação após queda e falha fechada.
import { describe, expect, test } from "bun:test";
import type { LauncherInstance } from "./contracts.ts";
import { createControlHandler } from "./control.ts";
import { CredentialStore } from "./credentials.ts";
import { memoryDesiredState } from "./desired.ts";
import { type LauncherApi, LauncherClient, LauncherError } from "./launcher-client.ts";
import { MachineSupervisor, type SocketControl, SupervisorError } from "./supervisor.ts";

const BOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const OTHER = "0c9e8b7a-1d2e-4f30-8a4b-5c6d7e8f9a0b";
const INSTANCE = "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11";
const noSockets: SocketControl = { close: () => {}, connected: () => false };

/** A launcher that keeps one container per bot, like the real one, with an await at every call. */
class FakeLauncher implements LauncherApi {
  readonly running = new Map<string, LauncherInstance>();
  readonly credentials = new Map<string, string>();
  starts = 0;
  inFlight = 0;
  maxInFlight = 0;
  fail: LauncherError["code"] | undefined;

  async start(botId: string, instanceId: string, credential: string): Promise<LauncherInstance> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await new Promise((r) => setTimeout(r, 5));
    this.inFlight--;
    if (this.fail) throw new LauncherError(this.fail);
    this.starts++;
    const instance: LauncherInstance = { botId, instanceId, state: "running", address: "172.30.0.2" };
    this.running.set(botId, instance);
    this.credentials.set(instanceId, credential);
    return instance;
  }
  async stop(botId: string): Promise<void> {
    await Promise.resolve();
    this.running.delete(botId);
  }
  async list(): Promise<readonly LauncherInstance[]> {
    await Promise.resolve();
    return [...this.running.values()];
  }
  async health() {
    return { proxy: this.fail !== "proxy_unavailable", machine: true };
  }
}

function setup() {
  const launcher = new FakeLauncher();
  const store = new CredentialStore();
  const closed: Array<[string, number]> = [];
  const sockets: SocketControl = {
    close: (id, code) => closed.push([id, code]),
    connected: () => false,
  };
  const supervisor = new MachineSupervisor(launcher, store, sockets);
  return { launcher, store, closed, supervisor };
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    return error instanceof SupervisorError ? error.code : "other";
  }
  return "none";
};

describe("start", () => {
  test("credencial só fica ativa depois que o launcher confirma o isolamento", async () => {
    const { launcher, store, supervisor } = setup();
    const status = await supervisor.start(BOT);
    expect(status).toMatchObject({ botId: BOT, desired: "running", state: "running" });
    const record = store.get(status.instanceId as string);
    expect(record).toMatchObject({ state: "active", botId: BOT, address: "172.30.0.2" });
    const credential = launcher.credentials.get(status.instanceId as string) as string;
    expect(store.verify(status.instanceId as string, credential).ok).toBe(true);
  });

  test("concorrência: pedidos simultâneos do mesmo bot sobem uma instância", async () => {
    const { launcher, supervisor } = setup();
    const results = await Promise.all(Array.from({ length: 8 }, () => supervisor.start(BOT)));
    expect(launcher.starts).toBe(1);
    expect(launcher.maxInFlight).toBe(1);
    expect(new Set(results.map((r) => r.instanceId)).size).toBe(1);
  });

  test("proxy indisponível: falha fechada e a credencial emitida é revogada", async () => {
    const { launcher, store, supervisor } = setup();
    launcher.fail = "proxy_unavailable";
    expect(await codeOf(supervisor.start(BOT))).toBe("proxy_unavailable");
    expect(supervisor.status(BOT).state).toBe("stopped");
    const [instanceId] = [...launcher.credentials.keys()];
    expect(instanceId).toBeUndefined();
    // Nenhuma credencial ficou utilizável.
    expect(store.revokeBot(BOT)).toEqual([]);
  });

  test("bot inválido é recusado antes de qualquer efeito", async () => {
    const { launcher, supervisor } = setup();
    expect(() => supervisor.start("../x")).toThrow(SupervisorError);
    expect(launcher.starts).toBe(0);
  });
});

describe("revogação", () => {
  test("revogar invalida a credencial, fecha o socket com 4401 e troca a instância", async () => {
    const { launcher, store, closed, supervisor } = setup();
    const first = await supervisor.start(BOT);
    const oldCredential = launcher.credentials.get(first.instanceId as string) as string;
    const second = await supervisor.revoke(BOT);
    expect(second.instanceId).not.toBe(first.instanceId);
    expect(closed).toContainEqual([first.instanceId as string, 4401]);
    expect(store.verify(first.instanceId as string, oldCredential)).toEqual({ ok: false, reason: "revoked" });
    expect(launcher.running.get(BOT)?.instanceId).toBe(second.instanceId as string);
  });

  test("parar revoga e remove; o volume é assunto do launcher (fica)", async () => {
    const { launcher, store, supervisor } = setup();
    const first = await supervisor.start(BOT);
    const status = await supervisor.stop(BOT);
    expect(status).toEqual({ botId: BOT, desired: "stopped", state: "stopped" });
    expect(launcher.running.has(BOT)).toBe(false);
    expect(store.get(first.instanceId as string)?.state).toBe("revoked");
  });
});

describe("reconciliação", () => {
  test("depois de uma queda do servidor, bot em execução desconhecido é adotado com credencial nova", async () => {
    const before = setup();
    await before.supervisor.start(BOT);
    // Novo processo: memória vazia, mesmo launcher.
    const store = new CredentialStore();
    const supervisor = new MachineSupervisor(before.launcher, store, { close: () => {}, connected: () => false });
    const oldInstance = before.launcher.running.get(BOT)?.instanceId;
    await supervisor.reconcile();
    const status = supervisor.status(BOT);
    expect(status.desired).toBe("running");
    expect(status.instanceId).toBeDefined();
    expect(status.instanceId).not.toBe(oldInstance);
    expect(before.launcher.running.get(BOT)?.instanceId).toBe(status.instanceId as string);
  });

  test("instância que saiu (credencial vencida, runner caído) é substituída", async () => {
    const { launcher, supervisor } = setup();
    const first = await supervisor.start(BOT);
    launcher.running.set(BOT, { botId: BOT, instanceId: first.instanceId as string, state: "stopped", exitCode: 2 });
    await supervisor.reconcile();
    expect(launcher.running.get(BOT)).toMatchObject({ state: "running" });
    expect(supervisor.status(BOT).instanceId).not.toBe(first.instanceId);
  });

  test("bot que deveria rodar e sumiu volta; bot parado de propósito não volta", async () => {
    const { launcher, supervisor } = setup();
    await supervisor.start(BOT);
    await supervisor.start(OTHER);
    await supervisor.stop(OTHER);
    launcher.running.clear();
    await supervisor.reconcile();
    expect(launcher.running.has(BOT)).toBe(true);
    expect(launcher.running.has(OTHER)).toBe(false);
  });

  test("container parado de bot parado de propósito é limpo, sem voltar", async () => {
    const desired = memoryDesiredState(new Map([[OTHER, false]]));
    const launcher = new FakeLauncher();
    const supervisor = new MachineSupervisor(launcher, new CredentialStore(), noSockets, () => {}, desired);
    launcher.running.set(OTHER, { botId: OTHER, instanceId: INSTANCE, state: "stopped", exitCode: 0 });
    await supervisor.reconcile();
    expect(launcher.running.has(OTHER)).toBe(false);
    expect(launcher.starts).toBe(0);
  });

  test("launcher fora do ar: reconciliação não derruba nada", async () => {
    const { supervisor } = setup();
    const broken = new MachineSupervisor(
      new LauncherClient(async () => {
        throw new Error("ECONNREFUSED");
      }),
      new CredentialStore(),
      { close: () => {}, connected: () => false },
    );
    await broken.reconcile();
    expect(await codeOf(broken.start(BOT))).toBe("launcher_unreachable");
    expect(supervisor.status(BOT).state).toBe("stopped");
  });
});

describe("cliente do launcher", () => {
  test("resposta fora do contrato vira launcher_unreachable; erro do launcher passa o código", async () => {
    const weird = new LauncherClient(async () => JSON.stringify({ v: 1, ok: true, op: "start", extra: 1 }));
    await expect(weird.list()).rejects.toMatchObject({ code: "launcher_unreachable" });
    const closed = new LauncherClient(async () => JSON.stringify({ v: 1, ok: false, code: "isolation_failed" }));
    await expect(closed.stop(BOT)).rejects.toMatchObject({ code: "isolation_failed" });
    const swapped = new LauncherClient(async () =>
      JSON.stringify({
        v: 1,
        ok: true,
        op: "start",
        instance: {
          botId: OTHER,
          instanceId: "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11",
          state: "running",
          address: "172.30.0.2",
        },
      }),
    );
    await expect(swapped.start(BOT, "7d3f2a50-6a1e-4c1b-9f0e-2b6f4c1d8a11", "a".repeat(43))).rejects.toMatchObject({
      code: "launcher_unreachable",
    });
  });
});

describe("controle local", () => {
  test("start, status, revoke e stop; entrada fora do formato é recusada", async () => {
    const { supervisor } = setup();
    const handler = createControlHandler(supervisor);
    const call = (body: unknown) =>
      handler(new Request("http://machine/v1/control", { method: "POST", body: JSON.stringify(body) }));
    expect(await (await call({ op: "start", botId: BOT })).json()).toMatchObject({
      ok: true,
      bot: { state: "running" },
    });
    expect(await (await call({ op: "status", botId: BOT })).json()).toMatchObject({ ok: true });
    expect((await call({ op: "revoke", botId: BOT })).status).toBe(200);
    expect((await call({ op: "stop", botId: BOT })).status).toBe(200);
    for (const bad of [{ op: "exec", botId: BOT }, { op: "start" }, { op: "start", botId: BOT, image: "x" }, []]) {
      expect((await call(bad)).status).toBe(400);
    }
  });
});

describe("correção 1: queda da entrada de máquina", () => {
  /** Uma "queda": novo supervisor, store vazio, mesmo launcher e mesmo volume de estado. */
  const restart = (launcher: FakeLauncher, desired: ReturnType<typeof memoryDesiredState>) => {
    const store = new CredentialStore();
    return { store, supervisor: new MachineSupervisor(launcher, store, noSockets, () => {}, desired) };
  };

  test("runners que já saíram com 2 (credencial perdida) voltam com credencial nova", async () => {
    const desired = memoryDesiredState();
    const launcher = new FakeLauncher();
    const first = new MachineSupervisor(launcher, new CredentialStore(), noSockets, () => {}, desired);
    const a = await first.start(BOT);
    const b = await first.start(OTHER);
    // A entrada caiu; os runners tentaram o hello antigo, foram recusados e saíram com 2.
    for (const [bot, status] of [
      [BOT, a],
      [OTHER, b],
    ] as const)
      launcher.running.set(bot, { botId: bot, instanceId: status.instanceId as string, state: "stopped", exitCode: 2 });
    const next = restart(launcher, desired);
    expect(next.supervisor.reconciled).toBe(false);
    await next.supervisor.reconcile();
    expect(next.supervisor.reconciled).toBe(true);
    for (const [bot, status] of [
      [BOT, a],
      [OTHER, b],
    ] as const) {
      expect(launcher.running.get(bot)).toMatchObject({ state: "running" });
      expect(next.supervisor.status(bot).instanceId).not.toBe(status.instanceId);
    }
  });

  test("também sem o registro: container parado sem dono é adotado (só stop explícito remove container)", async () => {
    const launcher = new FakeLauncher();
    launcher.running.set(BOT, { botId: BOT, instanceId: INSTANCE, state: "stopped", exitCode: 2 });
    const desired = memoryDesiredState();
    const { supervisor } = restart(launcher, desired);
    await supervisor.reconcile();
    expect(launcher.running.get(BOT)).toMatchObject({ state: "running" });
    expect(desired.saved.get(BOT)).toBe(true);
  });

  test("stop explícito sobrevive à queda e não ressuscita", async () => {
    const desired = memoryDesiredState();
    const launcher = new FakeLauncher();
    const first = new MachineSupervisor(launcher, new CredentialStore(), noSockets, () => {}, desired);
    await first.start(BOT);
    await first.stop(BOT);
    expect(desired.saved.get(BOT)).toBe(false);
    // Mesmo que um container tenha ficado (queda no meio do stop), o registro manda.
    launcher.running.set(BOT, { botId: BOT, instanceId: INSTANCE, state: "running", address: "172.30.0.2" });
    const { supervisor } = restart(launcher, desired);
    await supervisor.reconcile();
    expect(launcher.running.has(BOT)).toBe(false);
    expect(supervisor.status(BOT).desired).toBe("stopped");
  });

  test("a credencial antiga nunca volta a valer depois da queda", async () => {
    const desired = memoryDesiredState();
    const launcher = new FakeLauncher();
    const first = new MachineSupervisor(launcher, new CredentialStore(), noSockets, () => {}, desired);
    const before = await first.start(BOT);
    const oldCredential = launcher.credentials.get(before.instanceId as string) as string;
    const next = restart(launcher, desired);
    await next.supervisor.reconcile();
    expect(next.store.verify(before.instanceId as string, oldCredential)).toEqual({ ok: false, reason: "unknown" });
  });

  test("registro que não grava: o bot não é tocado", async () => {
    const desired = memoryDesiredState();
    desired.failSave = true;
    const launcher = new FakeLauncher();
    const supervisor = new MachineSupervisor(launcher, new CredentialStore(), noSockets, () => {}, desired);
    expect(await codeOf(supervisor.start(BOT))).toBe("state_unavailable");
    expect(launcher.starts).toBe(0);
  });
});
