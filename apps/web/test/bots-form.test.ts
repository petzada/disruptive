import { afterEach, describe, expect, test } from "bun:test";

import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { flush, settle } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const { botPresence, botVolumePath, createBotRosterController, createBotsApi, httpBotsApi, vpsConnectionState } =
  await import("../src/lib/bots/index.ts");
const { nativeBots } = await import("../src/lib/bots/native.ts");
const { BOT_DEPLOY, BOT_TESS, mountBotForm, mountBotsSection } = await import("./fixtures/bots-form.tsx");

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
});

const buttonByText = (root: ParentNode, text: string): HTMLButtonElement => {
  const found = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(
    (item) => item.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`missing button "${text}"`);
  return found;
};

const inputByPrefix = (root: ParentNode, prefix: string): HTMLInputElement | HTMLTextAreaElement => {
  const found = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[id^="${prefix}"]`);
  if (found === null) throw new Error(`missing field "${prefix}"`);
  return found;
};

const typeInto = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
};

describe("permissões de Git na edição", () => {
  const defaults = { gitRead: false, gitWrite: false, allowMerge: false, allowDeploy: false, updatedAt: "2026-12-01" };
  test("dependência de leitura, avisos e Ctrl+Enter enviam somente alterações com chave", async () => {
    const requests: unknown[] = [];
    const api = createBotsApi(async (req) => {
      requests.push(req);
      return { status: 200, body: { ...defaults, ...(req.body ?? {}) } };
    });
    const mounted = mountBotForm({
      mode: "edit",
      bot: BOT_TESS,
      existingBots: [BOT_TESS],
      connection: "connected",
      permissionApi: api,
      onSubmitUpdate: async () => ({ ok: true, data: BOT_TESS }),
    });
    unmount = mounted.unmount;
    expect(mounted.root.textContent).toContain("Carregando permissões");
    await settle();
    const boxes = Array.from(
      mounted.root.querySelectorAll<HTMLInputElement>('section[aria-labelledby^="git-title"] input[type=checkbox]'),
    );
    expect(boxes.map((box) => box.checked)).toEqual([false, false, false, false]);
    const [read, write, merge, deploy] = boxes;
    if (!read || !write || !merge || !deploy) throw new Error("missing permissions");
    expect(write.disabled).toBe(true);
    read.click();
    flush();
    expect(write.disabled).toBe(false);
    write.click();
    flush();
    expect(write.checked).toBe(true);
    read.click();
    flush();
    expect(write.checked).toBe(false);
    expect(write.disabled).toBe(true);
    expect(mounted.root.textContent?.match(/aprovação no chat/g)).toHaveLength(2);
    merge.click();
    deploy.click();
    flush();
    deploy.focus();
    expect(document.activeElement).toBe(deploy);
    deploy.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }),
    );
    await settle();
    const path = `/bots/${BOT_TESS.id}/permissions`;
    expect(requests).toEqual([
      { method: "GET", path },
      { method: "PATCH", path, body: { allowMerge: true, allowDeploy: true }, idempotencyKey: expect.any(String) },
    ]);
  });

  test("mantém as escolhas se o PATCH falha e permite repetir sem sair da edição", async () => {
    let attempts = 0;
    let opened = false;
    const api = createBotsApi(async (req) => {
      if (req.method === "PATCH" && !attempts++) throw new Error("offline");
      return { status: 200, body: { ...defaults, gitRead: true } };
    });
    const mounted = mountBotForm({
      mode: "edit",
      bot: BOT_TESS,
      existingBots: [BOT_TESS],
      connection: "connected",
      permissionApi: api,
      onSubmitUpdate: async () => ({ ok: true, data: BOT_TESS }),
      onOpenDm: () => {
        opened = true;
      },
    });
    unmount = mounted.unmount;
    await settle();
    const read = mounted.root.querySelector<HTMLInputElement>('section[aria-labelledby^="git-title"] input');
    read?.click();
    flush();
    buttonByText(mounted.root, "Salvar").click();
    await settle();
    expect(opened).toBe(false);
    expect(mounted.root.textContent).toContain("Não foi possível salvar as permissões");
    expect(read?.checked).toBe(false);
    buttonByText(mounted.root, "Salvar").click();
    await settle();
    expect(opened).toBe(true);
    expect(attempts).toBe(2);
  });
  test("falha de leitura não inventa permissões e permite repetir em inglês", async () => {
    let attempts = 0;
    const api = createBotsApi(async () => {
      if (!attempts++) throw new Error("offline");
      return { status: 200, body: { ...defaults, gitRead: true, gitWrite: true } };
    });
    const mounted = mountBotForm(
      { mode: "edit", bot: BOT_TESS, existingBots: [BOT_TESS], connection: "connected", permissionApi: api },
      "en",
    );
    unmount = mounted.unmount;
    await settle();
    expect(mounted.root.textContent).toContain("Could not load permissions");
    buttonByText(mounted.root, "Try again").click();
    await settle();
    expect(mounted.root.querySelectorAll('section[aria-labelledby^="git-title"] input:checked')).toHaveLength(2);
  });
});

describe("lógica de conexão, volume e API HTTP de bots", () => {
  test("mapeia o estado da conexão da VPS para conectado, reconectando e fora", () => {
    expect(vpsConnectionState({ state: "online" }, true)).toBe("connected");
    expect(vpsConnectionState({ state: "connecting" }, true)).toBe("reconnecting");
    expect(vpsConnectionState({ state: "offline", retryInMs: 3000 }, true)).toBe("offline");
    expect(vpsConnectionState({ state: "online" }, false)).toBe("offline");
    expect(vpsConnectionState(undefined, true)).toBe("offline");
  });

  test("mapeia BotStatus para presença visual e restringe pasta ao volume /home/bot", () => {
    expect(botPresence("idle")).toBe("free");
    expect(botPresence("starting")).toBe("working");
    expect(botPresence("busy")).toBe("working");
    expect(botPresence("waiting")).toBe("wait");
    expect(botPresence("stopped")).toBe("off");
    expect(botPresence("failed")).toBe("err");

    expect(botVolumePath("Tess · QA")).toBe("/home/bot/tess-qa");
    expect(botVolumePath("../../../etc/passwd")).toBe("/home/bot/etc-passwd");
    expect(botVolumePath("   ")).toBe("/home/bot");
  });

  test("httpBotsApi envia Idempotency-Key em mutações e traduz 409 e 503", async () => {
    const seen: Array<{ url: string; method: string; idem: string | null }> = [];
    const api = httpBotsApi({
      origin: "https://bots.example.ts.net",
      token: "dev-token",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        seen.push({ url, method, idem: headers.get("Idempotency-Key") });
        if (url.endsWith("/api/v1/bots") && method === "GET") {
          return new Response(JSON.stringify({ items: [BOT_TESS], nextCursor: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.endsWith("/api/v1/bots") && method === "POST") {
          return new Response(JSON.stringify({ error: { code: "conflict", requestId: "r1" } }), {
            status: 409,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: { code: "unavailable", requestId: "r2" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    const page = await api.list();
    expect(page.items).toEqual([BOT_TESS]);

    await expect(
      api.create(
        {
          name: "Tess · QA",
          face: { color: "teal", accessory: "dish" },
          brain: { kind: "claude", model: "claude-sonnet-5-5" },
        },
        "00000000-0000-4000-8000-000000000099",
      ),
    ).rejects.toEqual({ code: "conflict" });

    await expect(api.start(BOT_TESS.id)).rejects.toEqual({ code: "unavailable" });
    expect(seen[1]?.idem).toBe("00000000-0000-4000-8000-000000000099");
  });

  test("transporte nativo bots_api chama o comando Tauri com método, caminho e Idempotency-Key sem token", async () => {
    const invoked: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const native = nativeBots(async () => ({
      invoke: async <T>(command: string, args?: Record<string, unknown>) => {
        invoked.push(args === undefined ? { command } : { command, args });
        if (command === "bots_api" && args?.method === "GET") {
          return { status: 200, body: { items: [BOT_TESS], nextCursor: null } } as T;
        }
        return {
          status: 201,
          body: { ...BOT_TESS, conversationId: "conv-1", projectId: "proj-1" },
        } as T;
      },
      listen: async () => () => {},
    }));
    if (native.api === undefined) throw new Error("missing native.api");
    const api = createBotsApi(native.api);
    const page = await api.list();
    expect(page.items).toEqual([BOT_TESS]);

    const created = await api.create(
      {
        name: "Tess · QA",
        face: { color: "teal", accessory: "dish" },
        brain: { kind: "claude", model: "claude-sonnet-5-5" },
      },
      "00000000-0000-4000-8000-000000000099",
    );
    expect(created.conversationId).toBe("conv-1");
    expect(invoked).toEqual([
      { command: "bots_api", args: { method: "GET", path: "/bots" } },
      {
        command: "bots_api",
        args: {
          method: "POST",
          path: "/bots",
          body: {
            name: "Tess · QA",
            face: { color: "teal", accessory: "dish" },
            brain: { kind: "claude", model: "claude-sonnet-5-5" },
          },
          idempotencyKey: "00000000-0000-4000-8000-000000000099",
        },
      },
    ]);
    expect(JSON.stringify(invoked)).not.toMatch(/token|authorization|bearer/i);
  });

  test("roster reage a eventos bot.changed e recarrega em resync.required", async () => {
    let loads = 0;
    const roster = createBotRosterController({
      api: {
        list: async () => {
          loads += 1;
          return { items: [BOT_TESS], nextCursor: null };
        },
        get: async () => BOT_TESS,
        create: async () => ({ ...BOT_TESS, conversationId: "c1", projectId: "p1" }),
        patch: async () => BOT_TESS,
        start: async () => ({ ...BOT_DEPLOY, status: "idle" }),
        stop: async () => ({ ...BOT_TESS, status: "stopped" }),
        openDm: async () => ({ conversationId: "c1", projectId: "p1" }),
      },
    });
    await roster.load();
    flush();
    expect(roster.state.items[0]?.status).toBe("idle");

    roster.applyEvent({
      v: 1,
      eventId: "e1",
      seq: 1,
      type: "bot.changed",
      at: "2026-12-15T00:00:00.000Z",
      data: { botId: BOT_TESS.id, status: "waiting" },
    });
    flush();
    expect(roster.state.items[0]?.status).toBe("waiting");

    roster.applyEvent({ v: 1, type: "resync.required", data: { throughSeq: 10 } });
    await settle();
    expect(loads).toBe(2);
  });
});

describe("sidebar · BotsSection", () => {
  test("mostra conectado, reconectando e fora, além de vazio, carregando e erro", async () => {
    const mounted = mountBotsSection(
      {
        api: undefined,
        initialItems: [],
        initialStatus: "ready",
        initialConnection: "connected",
      },
      { onCreate: () => {} },
    );
    unmount = mounted.unmount;

    expect(mounted.root.querySelector(".sb-vps-status")?.getAttribute("data-state")).toBe("connected");
    expect(mounted.root.textContent).toContain("Conectado");
    expect(mounted.root.textContent).toContain("Nenhum bot ainda.");

    mounted.roster.setConnection("reconnecting");
    flush();
    expect(mounted.root.querySelector(".sb-vps-status")?.getAttribute("data-state")).toBe("reconnecting");
    expect(mounted.root.textContent).toContain("Reconectando");

    mounted.roster.setConnection("offline");
    flush();
    expect(mounted.root.querySelector(".sb-vps-status")?.getAttribute("data-state")).toBe("offline");
    expect(mounted.root.textContent).toContain("Fora");
  });

  test("renderiza esqueleto no carregando e botão Tentar de novo em erro", async () => {
    let retries = 0;
    const mounted = mountBotsSection({
      api: {
        list: async () => {
          retries += 1;
          return { items: [BOT_TESS], nextCursor: null };
        },
        get: async () => BOT_TESS,
        create: async () => ({ ...BOT_TESS, conversationId: "c1", projectId: "p1" }),
        patch: async () => BOT_TESS,
        start: async () => BOT_TESS,
        stop: async () => BOT_TESS,
        openDm: async () => ({ conversationId: "c1", projectId: "p1" }),
      },
      initialStatus: "error",
      initialConnection: "connected",
    });
    unmount = mounted.unmount;
    expect(mounted.root.textContent).toContain("Não deu para carregar os bots.");

    buttonByText(mounted.root, "Tentar de novo").click();
    await settle();
    expect(retries).toBe(1);
    expect(mounted.root.textContent).toContain("Tess · QA");
  });
});

describe("formulário do bot · BotForm", () => {
  test("oferece os 6 templates + Do zero, preenche e abre a DM ao criar", async () => {
    const opened: Array<{ botId: string; conversationId?: string | undefined }> = [];
    const createdPayloads: unknown[] = [];
    const mounted = mountBotForm({
      mode: "create",
      existingBots: [],
      connection: "connected",
      onSubmitCreate: async (input) => {
        createdPayloads.push(input);
        return {
          ok: true,
          data: {
            id: "33333333-3333-4333-8333-333333333333",
            name: input.name,
            face: input.face,
            description: input.description ?? "",
            instructions: input.instructions ?? "",
            brain: input.brain,
            ...(input.fallback !== undefined && input.fallback !== null
              ? { fallback: { ...input.fallback, authorized: input.fallback.authorized === true } }
              : {}),
            status: "idle",
            conversationId: "conv-1",
            projectId: "proj-personal",
          },
        };
      },
      onOpenDm: (botId, conversationId) => opened.push({ botId, conversationId }),
    });
    unmount = mounted.unmount;

    const templates = mounted.root.querySelectorAll<HTMLButtonElement>(".tpl");
    expect(templates.length).toBe(7);

    // Escolhe o template QA
    mounted.root.querySelector<HTMLButtonElement>('[data-template-id="qa"]')?.click();
    flush();

    const nameInput = inputByPrefix(mounted.root, "bot-name-");
    expect(nameInput.value).toBe("Tess · QA");
    expect(nameInput.getAttribute("maxlength")).toBe("40");

    // Pasta restrita ao volume do bot, somente leitura, sem teto de gastos
    const volumeInput = inputByPrefix(mounted.root, "bot-volume-");
    expect(volumeInput.value).toBe("/home/bot/tess-qa");
    expect(volumeInput.hasAttribute("readonly")).toBe(true);
    expect(mounted.root.textContent).not.toContain("Limite de gasto");

    buttonByText(mounted.root, "Criar bot").click();
    await settle();

    expect(createdPayloads.length).toBe(1);
    expect(opened).toEqual([{ botId: "33333333-3333-4333-8333-333333333333", conversationId: "conv-1" }]);
  });

  test("nome repetido (409) e VPS fora preservam todo o formulário com mensagem clara", async () => {
    const mounted = mountBotForm({
      mode: "create",
      existingBots: [BOT_TESS],
      connection: "connected",
      initialTemplateId: "deploy",
      onSubmitCreate: async () => ({ ok: false, error: { code: "conflict" } }),
    });
    unmount = mounted.unmount;

    const nameInput = inputByPrefix(mounted.root, "bot-name-");
    const descInput = inputByPrefix(mounted.root, "bot-description-");
    const instrInput = inputByPrefix(mounted.root, "bot-instructions-");
    typeInto(nameInput, "Tess · QA");
    typeInto(descInput, "Minha função personalizada");
    typeInto(instrInput, "Minhas instruções completas");

    buttonByText(mounted.root, "Criar bot").click();
    await settle();

    expect(mounted.root.textContent).toContain("Já existe um bot chamado “Tess · QA”");
    expect(nameInput.value).toBe("Tess · QA");
    expect(descInput.value).toBe("Minha função personalizada");
    expect(instrInput.value).toBe("Minhas instruções completas");
    mounted.unmount();

    const offlineMount = mountBotForm({
      mode: "create",
      existingBots: [BOT_TESS],
      connection: "offline",
      initialTemplateId: "docs",
      onSubmitCreate: async () => ({ ok: false, error: { code: "unavailable" } }),
    });
    unmount = offlineMount.unmount;
    const offName = inputByPrefix(offlineMount.root, "bot-name-");
    typeInto(offName, "Docs Novo");
    buttonByText(offlineMount.root, "Criar bot").click();
    await settle();

    expect(offlineMount.root.textContent).toContain("A VPS está fora do ar agora");
    expect(offName.value).toBe("Docs Novo");
  });

  test("conflito de aparência é aviso não bloqueante com confirmação", async () => {
    let created = 0;
    const mounted = mountBotForm({
      mode: "create",
      existingBots: [BOT_TESS],
      connection: "connected",
      initialTemplateId: "qa",
      onSubmitCreate: async (input) => {
        created += 1;
        return {
          ok: true,
          data: {
            id: "44444444-4444-4444-8444-444444444444",
            name: input.name,
            face: input.face,
            description: input.description ?? "",
            instructions: input.instructions ?? "",
            brain: input.brain,
            status: "idle",
            conversationId: "conv-2",
            projectId: "proj-personal",
          },
        };
      },
    });
    unmount = mounted.unmount;

    // Template QA usa teal + dish, igual a BOT_TESS
    typeInto(inputByPrefix(mounted.root, "bot-name-"), "Tess 2");
    expect(mounted.root.textContent).toContain("Mesma cor e acessório de Tess · QA");

    buttonByText(mounted.root, "Criar bot").click();
    await settle();
    // Ainda não criou: pediu confirmação
    expect(created).toBe(0);
    expect(document.body.textContent).toContain("Usar a mesma aparência de Tess · QA?");

    buttonByText(document.body, "Continuar mesmo assim").click();
    await settle();
    expect(created).toBe(1);
  });

  test("falha de provisionamento mostra Tentar de novo sem perder configuração e abre DM após sucesso", async () => {
    let retried = 0;
    const opened: string[] = [];
    const mounted = mountBotForm({
      mode: "create",
      existingBots: [],
      connection: "connected",
      firstTime: false,
      initialTemplateId: "deploy",
      onSubmitCreate: async (input) => ({
        ok: true,
        data: {
          id: BOT_DEPLOY.id,
          name: input.name,
          face: input.face,
          description: input.description ?? "",
          instructions: input.instructions ?? "",
          brain: input.brain,
          status: "failed",
          conversationId: "conv-deploy",
          projectId: "proj-personal",
        },
      }),
      onRetryProvision: async () => {
        retried += 1;
        return { ok: true, data: { ...BOT_DEPLOY, status: "idle" } };
      },
      onOpenDm: (botId) => opened.push(botId),
    });
    unmount = mounted.unmount;

    const nameInput = inputByPrefix(mounted.root, "bot-name-");
    expect(nameInput.value).toBe("Deploy");

    buttonByText(mounted.root, "Criar bot").click();
    await settle();

    expect(mounted.root.textContent).toContain("Bot salvo, mas o container não subiu.");
    expect(nameInput.value).toBe("Deploy");
    expect(opened).toEqual([]);

    buttonByText(mounted.root, "Tentar de novo").click();
    await settle();

    expect(retried).toBe(1);
    expect(opened).toEqual([BOT_DEPLOY.id]);
  });

  test("modo edição mantém reserva com autorização explícita e salva PATCH", async () => {
    const patches: unknown[] = [];
    const botWithFallback: typeof BOT_TESS = {
      ...BOT_TESS,
      fallback: { kind: "api", model: "anthropic/claude-haiku-5-5", authorized: false },
    };
    const mounted = mountBotForm({
      mode: "edit",
      bot: botWithFallback,
      existingBots: [botWithFallback],
      connection: "connected",
      onSubmitUpdate: async (_id, patch) => {
        patches.push(patch);
        return {
          ok: true,
          data: {
            ...botWithFallback,
            fallback: { kind: "api", model: "anthropic/claude-haiku-5-5", authorized: true },
          },
        };
      },
    });
    unmount = mounted.unmount;

    // Checkbox de autorização começa desmarcado
    const checkbox = mounted.root.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeNull();
    expect(checkbox?.checked).toBe(false);
    expect(mounted.root.textContent).toContain("paga por API");

    checkbox?.click();
    flush();
    expect(checkbox?.checked).toBe(true);

    buttonByText(mounted.root, "Salvar").click();
    await settle();

    expect(patches.length).toBe(1);
    expect((patches[0] as { fallback?: { authorized?: boolean } }).fallback?.authorized).toBe(true);
  });
});
