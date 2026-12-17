/**
 * Comportamento do script da página web da VPS, com DOM (happy-dom, sem registrar globais) e `fetch` e relógio
 * controlados pelo teste.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { type PageEnv, startPage } from "./app.ts";
import { renderPage } from "./page.ts";

const ORIGIN = "https://bots.example.ts.net";
const NOW = Date.parse("2026-12-14T12:00:00.000Z");
const DEVICES = {
  items: [
    {
      id: "11111111-1111-4111-8111-111111111111",
      label: "Notebook",
      kind: "desktop",
      lastSeenAt: "2026-12-14T11:59:00.000Z",
    },
    { id: "22222222-2222-4222-8222-222222222222", label: "Celular", kind: "pwa" },
  ],
  nextCursor: null,
};

type Reply = Response | Promise<Response> | "network";
interface Call {
  method: string;
  path: string;
  body?: unknown;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const fail = (status: number, code: string) => json(status, { error: { code, requestId: "r" } });
const noContent = () => new Response(null, { status: 204 });

function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let windows: Window[] = [];
afterEach(async () => {
  for (const window of windows) await window.happyDOM.close();
  windows = [];
});

/** Monta a página em pt-BR, com uma fila de respostas por rota `MÉTODO caminho`. */
function setup(routes: Record<string, Reply[]>) {
  const window = new Window({
    url: `${ORIGIN}/`,
    settings: { disableJavaScriptFileLoading: true, disableJavaScriptEvaluation: true, disableCSSFileLoading: true },
  });
  windows.push(window);
  const document = window.document as unknown as Document;
  document.write(renderPage("pt-BR"));
  const calls: Call[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const clipboard: string[] = [];
  const env: PageEnv = {
    document,
    origin: ORIGIN,
    now: () => NOW,
    fetch: async (input, init) => {
      const method = init?.method ?? "GET";
      const path = input.replace(/^\/api\/v1/, "");
      const call: Call = { method, path };
      if (typeof init?.body === "string") call.body = JSON.parse(init.body);
      calls.push(call);
      inits.push(init);
      const reply = routes[`${method} ${path}`]?.shift();
      if (reply === undefined) throw new Error(`rota sem resposta: ${method} ${path}`);
      if (reply === "network") throw new TypeError("Failed to fetch");
      return reply;
    },
    setTimeout: (run) => {
      nextTimer += 1;
      timers.set(nextTimer, run);
      return nextTimer;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
    writeClipboard: async (text) => {
      clipboard.push(text);
    },
  };
  const page = startPage(env);
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const visible = (id: string) => !$(id).hasAttribute("hidden");
  const click = (id: string) => $(id).click();
  const submitLogin = () =>
    $("login-form").dispatchEvent(new window.Event("submit", { cancelable: true }) as unknown as Event);
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const runTimers = () => {
    const pending = [...timers.values()];
    timers.clear();
    for (const run of pending) run();
  };
  return { document, page, calls, inits, timers, clipboard, $, visible, click, submitLogin, settle, runTimers };
}

type Page = ReturnType<typeof setup>;

async function loggedIn(routes: Record<string, Reply[]> = {}): Promise<Page> {
  const page = setup({ "GET /devices": [json(200, DEVICES), json(200, DEVICES)], ...routes });
  await page.page.ready;
  await page.settle();
  expect(page.visible("owner-view")).toBe(true);
  return page;
}

async function pair(page: Page) {
  page.click("pair");
  await page.settle();
}

/** Nada da sessão fica no DOM, nem escondido. */
function expectNothingSensitive(page: Page) {
  expect(page.$("pair-code").textContent).toBe("");
  expect(page.$("pair-origin").textContent).toBe("");
  expect(page.$("qr").childNodes.length).toBe(0);
  expect(page.$("devices").childNodes.length).toBe(0);
  expect(page.$<HTMLInputElement>("password").value).toBe("");
  expect(page.$("revoke-text").textContent).toBe("");
  expect(page.$<HTMLDialogElement>("revoke-dialog").hasAttribute("open")).toBe(false);
  expect(page.document.body.textContent).not.toContain("1234 5678");
  expect(page.document.body.textContent).not.toContain("Celular");
  expect(page.timers.size).toBe(0);
}

describe("login", () => {
  test("sem sessão mostra o login; entrar mostra os aparelhos e limpa a senha", async () => {
    const page = setup({
      "GET /devices": [fail(401, "unauthenticated"), json(200, DEVICES)],
      "POST /session": [json(201, { memberId: "m" })],
    });
    await page.page.ready;
    expect(page.visible("login-view")).toBe(true);
    expect(page.visible("owner-view")).toBe(false);
    expect(page.visible("login-error")).toBe(false);

    page.$<HTMLInputElement>("email").value = " dono@example.com ";
    page.$<HTMLInputElement>("password").value = "uma senha longa";
    page.submitLogin();
    await page.settle();
    expect(page.calls[1]).toEqual({
      method: "POST",
      path: "/session",
      body: { email: "dono@example.com", password: "uma senha longa" },
    });
    // Com a política do documento ou sem ela, o Safari manda `Origin` certo, e não `null` (#349).
    expect(page.inits.map((init) => init?.referrerPolicy)).toEqual(["same-origin", "same-origin", "same-origin"]);
    expect(page.visible("owner-view")).toBe(true);
    expect(page.visible("logout")).toBe(true);
    expect(page.$<HTMLInputElement>("password").value).toBe("");
    expect(page.$("devices").textContent).toContain("Notebook");
    expect(page.$("devices").textContent).toContain("Celular");
  });

  test("senha errada e limite de tentativas dão mensagens sem revelar a conta", async () => {
    const page = setup({
      "GET /devices": [fail(401, "unauthenticated")],
      "POST /session": [
        fail(401, "unauthenticated"),
        json(429, { error: { code: "rate_limited", requestId: "r", retryAfterMs: 4200 } }),
      ],
    });
    await page.page.ready;
    const submit = async () => {
      page.$<HTMLInputElement>("email").value = "dono@example.com";
      page.$<HTMLInputElement>("password").value = "errada";
      page.submitLogin();
      await page.settle();
    };
    await submit();
    expect(page.$("login-error").textContent).toBe("E-mail ou senha incorretos.");
    expect(page.$<HTMLInputElement>("password").value).toBe("");
    await submit();
    expect(page.$("login-error").textContent).toBe("Muitas tentativas. Tente de novo em 5 s.");
    expect(page.visible("owner-view")).toBe(false);
  });
});

describe("pareamento", () => {
  test("gera código e QR com a origem da página; ao vencer, o código sai do DOM", async () => {
    const page = await loggedIn({
      "POST /pairings": [json(201, { code: "12345678", expiresAt: "2026-12-14T12:05:00.000Z" })],
    });
    await pair(page);
    expect(page.visible("pair-result")).toBe(true);
    expect(page.$("pair-code").textContent).toBe("1234 5678");
    expect(page.$("pair-origin").textContent).toBe(ORIGIN);
    const path = page.$("qr").querySelector("path");
    expect(path?.getAttribute("d")).toMatch(/^M\d+ \d+h1v1h-1z/);
    expect(page.$("qr").getAttribute("viewBox")).toMatch(/^0 0 \d+ \d+$/);
    expect(page.$("pair").textContent).toBe("Gerar outro código");

    // #351: a página diz que o celular abre o PWA do Serve em `/bots/` e que dá para instalar.
    const phone = page.$("pair-phone").textContent ?? "";
    expect(phone).toContain(`${ORIGIN}/bots/`);
    expect(phone).toContain("Adicionar à tela de início");
    expect(page.$("copy-qr").textContent).toBe("Copiar link de pareamento");

    page.click("copy-qr");
    await page.settle();
    expect(page.clipboard).toEqual([`${ORIGIN}/bots/#pair=12345678`]);

    page.runTimers();
    await page.settle();
    expect(page.$("pair-code").textContent).toBe("");
    expect(page.$("qr").childNodes.length).toBe(0);
    expect(page.$("pair-error").textContent).toBe("O código venceu. Gere outro.");
  });

  test("sessão perdida ao gerar o código volta ao login sem deixar nada na tela", async () => {
    const page = await loggedIn({ "POST /pairings": [fail(401, "unauthenticated")] });
    await pair(page);
    expect(page.visible("login-view")).toBe(true);
    expect(page.$("login-error").textContent).toBe("Sua sessão terminou. Entre de novo.");
    expectNothingSensitive(page);
  });

  test("resposta fora do contrato não desenha nada", async () => {
    const page = await loggedIn({ "POST /pairings": [json(201, { code: "<b>1</b>", expiresAt: "x" })] });
    await pair(page);
    expect(page.visible("pair-result")).toBe(false);
    expect(page.$("pair-error").textContent).toBe("Não deu para gerar o código.");
  });
});

describe("revogação", () => {
  test("pede confirmação, revoga pelo id e recarrega a lista", async () => {
    const page = await loggedIn({
      "DELETE /devices/22222222-2222-4222-8222-222222222222": [noContent()],
    });
    const buttons = [...page.$("devices").querySelectorAll("button")];
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Tirar acesso de Notebook",
      "Tirar acesso de Celular",
    ]);
    buttons[1]?.click();
    expect(page.$<HTMLDialogElement>("revoke-dialog").hasAttribute("open")).toBe(true);
    expect(page.$("revoke-text").textContent).toContain("Celular");
    page.click("revoke-confirm");
    await page.settle();
    expect(page.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /devices",
      "DELETE /devices/22222222-2222-4222-8222-222222222222",
      "GET /devices",
    ]);
    expect(page.$("flash").textContent).toBe("Celular não tem mais acesso.");
    expect(page.$<HTMLDialogElement>("revoke-dialog").hasAttribute("open")).toBe(false);
  });

  test("cancelar não chama a VPS", async () => {
    const page = await loggedIn();
    [...page.$("devices").querySelectorAll("button")][0]?.click();
    page.click("revoke-cancel");
    page.click("revoke-confirm");
    await page.settle();
    expect(page.calls).toHaveLength(1);
  });
});

describe("saída", () => {
  test("saída confirmada volta ao login e limpa código, QR, lista, diálogo, senha e temporizadores", async () => {
    const page = await loggedIn({
      "POST /pairings": [json(201, { code: "12345678", expiresAt: "2026-12-14T12:05:00.000Z" })],
      "DELETE /session": [noContent()],
    });
    await pair(page);
    [...page.$("devices").querySelectorAll("button")][1]?.click();
    page.click("logout");
    await page.settle();
    expect(page.visible("login-view")).toBe(true);
    expect(page.visible("owner-view")).toBe(false);
    expect(page.visible("logout")).toBe(false);
    expectNothingSensitive(page);
  });

  test("sessão já ausente (401) também conta como saída", async () => {
    const page = await loggedIn({ "DELETE /session": [fail(401, "unauthenticated")] });
    page.click("logout");
    await page.settle();
    expect(page.visible("login-view")).toBe(true);
  });

  for (const [name, reply] of [
    ["rede", "network"],
    ["503", fail(503, "unavailable")],
    ["403", fail(403, "forbidden")],
  ] as const) {
    test(`falha de saída (${name}) não afirma a saída, esconde os dados e deixa tentar de novo`, async () => {
      const page = await loggedIn({
        "POST /pairings": [json(201, { code: "12345678", expiresAt: "2026-12-14T12:05:00.000Z" })],
        "DELETE /session": [reply, noContent()],
      });
      await pair(page);
      page.click("logout");
      await page.settle();
      expect(page.visible("login-view")).toBe(false);
      expect(page.visible("owner-view")).toBe(false);
      expect(page.visible("logout")).toBe(true);
      expect(page.$<HTMLButtonElement>("logout").disabled).toBe(false);
      expect(page.$("flash").textContent).toBe(
        "Não deu para confirmar a saída. Os dados saíram desta tela; tente sair de novo.",
      );
      expect(page.$("flash").getAttribute("role")).toBe("alert");
      expectNothingSensitive(page);

      page.click("logout");
      await page.settle();
      expect(page.visible("login-view")).toBe(true);
      expect(page.visible("flash")).toBe(false);
    });
  }

  test("respostas atrasadas de código e lista não voltam depois da saída", async () => {
    const pairing = deferred();
    const list = deferred();
    const page = await loggedIn({
      "GET /devices": [json(200, DEVICES), list.promise],
      "POST /pairings": [pairing.promise],
      "DELETE /session": [noContent()],
    });
    page.click("pair");
    // Recarga da lista em andamento quando a pessoa sai.
    page.click("devices-more");
    await page.settle();
    page.click("logout");
    await page.settle();
    pairing.resolve(json(201, { code: "12345678", expiresAt: "2026-12-14T12:05:00.000Z" }));
    list.resolve(json(200, DEVICES));
    await page.settle();
    expect(page.visible("login-view")).toBe(true);
    expectNothingSensitive(page);
  });

  test("lista atrasada de antes da saída não entra no novo login", async () => {
    const slow = deferred();
    const page = setup({
      "GET /devices": [json(200, DEVICES), slow.promise, json(200, { items: [], nextCursor: null })],
      "POST /pairings": [json(201, { code: "12345678", expiresAt: "2026-12-14T12:05:00.000Z" })],
      "DELETE /session": [noContent()],
      "POST /session": [json(201, { memberId: "m" })],
    });
    await page.page.ready;
    await page.settle();
    await pair(page);
    // A recarga depois do código fica pendurada.
    page.runTimers();
    page.click("logout");
    await page.settle();
    page.$<HTMLInputElement>("email").value = "dono@example.com";
    page.$<HTMLInputElement>("password").value = "uma senha longa";
    page.submitLogin();
    await page.settle();
    slow.resolve(json(200, DEVICES));
    await page.settle();
    expect(page.visible("owner-view")).toBe(true);
    expect(page.$("devices").childNodes.length).toBe(0);
    expect(page.visible("devices-empty")).toBe(true);
  });
});
