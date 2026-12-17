import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../../../packages/ui/test/setup.ts";

setupDom();
const { settle, waitFor } = await import("../../../packages/ui/test/fixtures/mount.tsx");
const lib = await import("../src/lib/bots/whatsapp.ts");
const { BOT_TESS, BOT_DEPLOY } = await import("./fixtures/bots-form.tsx");
const { PROJECT_ID, QR_PNG, account, chat, chatId, message, mountWhatsApp, scope, whatsappServer } = await import(
  "./fixtures/whatsapp.tsx"
);

/** Conteúdo hostil vindo do WhatsApp: tem que aparecer como texto, nunca virar elemento. */
const HOSTILE = '<img src=x onerror="window.__pwned = true"><script>window.__pwned = true</script>';

const buttons = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].filter((b) => b.textContent?.trim() === label);
const button = (root: ParentNode, label: string) => {
  const found = buttons(root, label)[0];
  if (found === undefined) throw new Error(`botão: ${label}`);
  return found;
};
function type(field: HTMLInputElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
const press = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
const changed = (state: string, extra: Record<string, string> = {}) => ({
  v: 1,
  eventId: `e-${Math.random()}`,
  seq: 1,
  type: "whatsapp.changed",
  at: "2026-12-16T10:00:00.000Z",
  data: { state, ...extra },
});

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  delete (globalThis as { __pwned?: boolean }).__pwned;
});

describe("regras puras", () => {
  test("QR, código, número, conversa do dono, busca e eventos", () => {
    expect(lib.qrImageSource(QR_PNG)).toBe(`data:image/png;base64,${QR_PNG}`);
    expect(lib.qrImageSource(`data:image/png;base64,${QR_PNG}`)).toBe(`data:image/png;base64,${QR_PNG}`);
    expect(lib.qrImageSource("https://evil.example/qr.png")).toBeUndefined();
    expect(lib.qrImageSource("data:image/svg+xml;base64,PHN2Zz4=")).toBeUndefined();
    expect(lib.qrImageSource("abc")).toBeUndefined();
    expect(lib.qrImageSource(undefined)).toBeUndefined();

    expect(lib.formatPairingCode("abcd1234")).toBe("ABCD-1234");
    expect(lib.formatPairingCode("PAR00001")).toBe("PAR0-0001");
    expect(lib.formatPairingCode("<b>")).toBeUndefined();

    expect(lib.normalizePhone("+55 (11) 99999-0000")).toBe("5511999990000");
    expect(lib.normalizePhone("123")).toBeUndefined();
    expect(lib.normalizePhone("55a11")).toBeUndefined();
    expect(lib.ownerNumber("5511999990000@s.whatsapp.net")).toBe("+55 11 99999-0000");
    expect(lib.ownerNumber("15551234567:3@s.whatsapp.net")).toBe("+15551234567");
    expect(lib.ownerNumber("x@s.whatsapp.net")).toBeUndefined();

    expect(lib.isOwnerChat({ kind: "self", ownerOnly: false })).toBe(true);
    expect(lib.isOwnerChat({ kind: "group", ownerOnly: true })).toBe(true);
    expect(lib.isOwnerChat({ kind: "group", ownerOnly: false })).toBe(false);
    expect(lib.isOwnerChat({ kind: "direct", ownerOnly: false })).toBe(false);

    // A busca vai no alfabeto do proxy: espaço vira `+` e o resto sai.
    expect(lib.chatsPath("Ana Paula")).toBe("/whatsapp/chats?query=Ana+Paula&limit=50");
    expect(lib.chatsPath("  <b>%  ")).toBe("/whatsapp/chats?query=b&limit=50");
    expect(lib.chatsPath("", "YWJj")).toBe("/whatsapp/chats?after=YWJj&limit=50");
    expect(() => lib.chatsPath("", "a%2F")).toThrow();

    expect(lib.whatsappEvent({ type: "whatsapp.changed", data: { state: "pending_qr", qr: "x" } })).toEqual({
      type: "whatsapp.changed",
      state: "pending_qr",
      qr: "x",
    });
    expect(lib.whatsappEvent({ type: "whatsapp.changed", data: { state: "inventado" } })).toBeUndefined();
    expect(
      lib.whatsappEvent({ type: "whatsapp-chat.changed", data: { chatId: "c", lastMessageAt: "2026-12-16" } }),
    ).toEqual({ type: "whatsapp-chat.changed", chatId: "c", lastMessageAt: "2026-12-16" });
    expect(lib.whatsappEvent({ type: "resync.required" })).toEqual({ type: "resync" });
    expect(lib.whatsappEvent({ type: "bot.changed", data: {} })).toBeUndefined();
  });
});

describe("tile WhatsApp", () => {
  test("estados de conexão: sem conta, QR, QR expirando, novo QR, conectando e conectado", async () => {
    const server = whatsappServer({ chats: [chat(1, "Ana")] });
    const view = mountWhatsApp(server.transport, { pairingTtlMs: 150 });
    unmount = view.unmount;

    // Sem conta: o campo da chave vai para o cofre.
    await waitFor(() => view.root.textContent?.includes("Ligue seu WhatsApp aos bots") === true);
    expect(view.root.querySelector('[data-state="none"]')?.textContent).toContain("não ligado");
    const key = view.root.querySelector<HTMLInputElement>('input[type="password"]') as HTMLInputElement;
    type(key, "miau-SENTINELA");
    await settle();
    button(view.root, "Guardar no cofre e ligar").click();
    await waitFor(() => view.root.textContent?.includes("Leia o QR no celular") === true);
    const secret = server.calls.find((c) => c.path === "/secrets");
    expect(secret?.body).toEqual({
      name: "WhatsMiau · chave",
      type: "api_key",
      purpose: "connector",
      access: { botIds: [], projectIds: [], allBots: false, ade: false },
      value: "miau-SENTINELA",
    });
    expect(server.calls.find((c) => c.path === "/whatsapp/account" && c.method === "POST")?.body).toEqual({
      apiSecretId: "5ec00000-0000-4000-8000-000000000001",
    });
    expect(document.body.innerHTML).not.toContain("miau-SENTINELA");
    expect(view.root.textContent).toContain("Esperando o QR do WhatsApp");

    // O QR chega só pelo evento: imagem `data:` PNG, com a contagem.
    view.emit(changed("pending_qr", { qr: `data:image/png;base64,${QR_PNG}` }));
    await waitFor(() => view.root.querySelector("img.wa-qr") !== null);
    const img = view.root.querySelector<HTMLImageElement>("img.wa-qr") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(`data:image/png;base64,${QR_PNG}`);
    expect(img.getAttribute("alt")).toBe("QR para ligar o WhatsApp aos bots");
    expect(view.root.textContent).toContain("Vale por mais 1 segundo");
    // Nunca vai para armazenamento nem para a URL.
    expect(JSON.stringify({ ...localStorage })).not.toContain(QR_PNG);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(QR_PNG);
    expect(location.href).not.toContain(QR_PNG);

    // Expira: a imagem sai e fica o aviso.
    await waitFor(() => view.root.querySelector("img.wa-qr") === null);
    expect(view.root.textContent).toContain("O QR expirou");
    expect(document.body.innerHTML).not.toContain(QR_PNG);

    // O servidor renova: um QR novo volta a valer.
    view.emit(changed("pending_qr", { qr: QR_PNG }));
    await waitFor(() => view.root.querySelector("img.wa-qr") !== null);
    expect(view.root.textContent).not.toContain("O QR expirou");

    // QR que não é PNG em base64 é ignorado.
    view.emit(changed("pending_qr", { qr: "https://evil.example/qr.png" }));
    await settle();
    expect(view.root.querySelector("img.wa-qr")?.getAttribute("src")).toBe(`data:image/png;base64,${QR_PNG}`);

    // Conectando: o QR sai da memória na hora.
    server.state.account = account("connecting");
    view.emit(changed("connecting"));
    await waitFor(() => view.root.textContent?.includes("Conectando ao WhatsApp") === true);
    expect(view.root.querySelector("img.wa-qr")).toBeNull();

    // Conectado: o número do dono, o histórico e as conversas.
    server.state.account = account("connected", {
      ownerJid: "5511999990000@s.whatsapp.net",
      historyImportedAt: "2026-12-16T09:00:00.000Z",
    });
    view.emit(changed("connected"));
    await waitFor(() => view.root.textContent?.includes("Conectado como +55 11 99999-0000") === true);
    expect(view.root.querySelector('[data-state="connected"]')?.textContent).toContain("conectado");
    await waitFor(() => view.root.querySelectorAll(".wa-chat").length === 1);
    expect(view.root.textContent).toContain("Histórico importado em");
  });

  test("celular desconectado, erro, código de pareamento e offline", async () => {
    const server = whatsappServer({ account: account("logged_out") });
    const view = mountWhatsApp(server.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.textContent?.includes("O celular desconectou") === true);
    expect(view.root.querySelector('[data-state="logged_out"]')?.textContent).toContain("desconectado no celular");

    // Ligar de novo: remove a conta e volta ao campo da chave.
    button(view.root, "Ligar de novo").click();
    await waitFor(() => view.root.textContent?.includes("Ligue seu WhatsApp aos bots") === true);
    expect(server.calls.some((c) => c.method === "DELETE" && c.path === "/whatsapp/account")).toBe(true);
    view.unmount();

    // Código de pareamento: número só com dígitos, o código chega pelo evento.
    const pairing = whatsappServer({ account: account("pending_qr") });
    const second = mountWhatsApp(pairing.transport, { locale: "en" });
    unmount = second.unmount;
    await waitFor(() => second.root.textContent?.includes("Scan the QR with your phone") === true);
    const codeTab = [...second.root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (tab) => tab.textContent?.trim() === "Code",
    ) as HTMLButtonElement;
    codeTab.click();
    codeTab.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => second.root.querySelector('input[type="tel"]') !== null);
    type(second.root.querySelector('input[type="tel"]') as HTMLInputElement, "+55 (11) 99999-0000");
    await settle();
    button(second.root, "Get code").click();
    await waitFor(() => pairing.calls.some((c) => c.path === "/whatsapp/account/pairing-code"));
    expect(pairing.calls.find((c) => c.path === "/whatsapp/account/pairing-code")?.body).toEqual({
      phone: "5511999990000",
    });
    second.emit(changed("pending_qr", { pairingCode: "abcd1234" }));
    await waitFor(() => second.root.querySelector(".wa-code")?.textContent === "ABCD-1234");
    second.unmount();

    const broken = whatsappServer({ account: account("error") });
    const third = mountWhatsApp(broken.transport);
    unmount = third.unmount;
    await waitFor(() => third.root.textContent?.includes("O WhatsApp deu erro") === true);
    third.unmount();

    const offline = whatsappServer();
    offline.state.fail = () => ({ code: "network" });
    const fourth = mountWhatsApp(offline.transport);
    unmount = fourth.unmount;
    await waitFor(() => fourth.root.textContent?.includes("Sem conexão com a VPS") === true);
  });

  test("nível por bot: troca com a versão, 409 recarrega e avisa", async () => {
    const server = whatsappServer({
      account: account("connected"),
      chats: [chat(1, "Ana")],
      messages: { [chatId(1)]: [message(1, "Oi")] },
      scopes: { [chatId(1)]: [scope(BOT_TESS.id, "blocked"), scope(BOT_DEPLOY.id, "auto", 3)] },
    });
    const view = mountWhatsApp(server.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".wa-chat").length === 1);
    (view.root.querySelector(".wa-chat") as HTMLButtonElement).click();
    await waitFor(() => view.root.querySelectorAll(".wa-scope").length === 2);

    const tess = () => view.root.querySelector(`[data-scope="${BOT_TESS.id}:${PROJECT_ID}"]`) as HTMLElement;
    const pick = (level: string) => tess().querySelector(`[data-level="${level}"]`) as HTMLButtonElement;
    expect(tess().querySelector("fieldset")?.getAttribute("aria-label")).toBe("Nível de Tess · QA em Loja");
    expect(pick("blocked").getAttribute("aria-pressed")).toBe("true");

    // Rascunho: PUT com a versão lida (0, sem linha gravada).
    pick("draft").focus();
    pick("draft").click();
    await waitFor(() => pick("draft").getAttribute("aria-pressed") === "true");
    const puts = () => server.calls.filter((c) => c.method === "PUT");
    expect(puts()[0]?.path).toBe(`/whatsapp/chats/${chatId(1)}/scopes/${BOT_TESS.id}`);
    expect(puts()[0]?.body).toEqual({ projectId: PROJECT_ID, level: "draft", version: 0 });
    expect(puts()[0]?.idempotencyKey).toBeDefined();

    // Sozinho com outro bot já sozinho: 409, a lista recarrega e o aviso explica.
    const reads = server.calls.filter((c) => c.method === "GET" && c.path.endsWith("/scopes")).length;
    pick("auto").click();
    await waitFor(() => view.root.textContent?.includes("outro bot já responde sozinho") === true);
    expect(server.calls.filter((c) => c.method === "GET" && c.path.endsWith("/scopes")).length).toBeGreaterThan(reads);
    expect(pick("draft").getAttribute("aria-pressed")).toBe("true");
    expect(puts()[1]?.body).toEqual({ projectId: PROJECT_ID, level: "auto", version: 1 });

    // Alguém mudou antes (versão antiga): 409 também recarrega com a versão nova.
    server.state.scopes[chatId(1)] = [scope(BOT_TESS.id, "blocked", 7), scope(BOT_DEPLOY.id, "draft", 3)];
    pick("auto").click();
    await waitFor(() => pick("blocked").getAttribute("aria-pressed") === "true");
    pick("auto").click();
    await waitFor(() => pick("auto").getAttribute("aria-pressed") === "true");
    expect(puts().at(-1)?.body).toEqual({ projectId: PROJECT_ID, level: "auto", version: 7 });
  });

  test("padrão por bot e ligações do dono", async () => {
    const server = whatsappServer({
      account: account("connected"),
      chats: [chat(1, "", { kind: "self" }), chat(2, "Só eu", { kind: "group", ownerOnly: true })],
      defaults: {
        [BOT_TESS.id]: [{ projectId: PROJECT_ID, level: "blocked", version: 0 }],
        [BOT_DEPLOY.id]: [{ projectId: PROJECT_ID, level: "draft", version: 2 }],
      },
    });
    const view = mountWhatsApp(server.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".wa-chat").length === 2);
    expect(view.root.querySelector(".wa-chat")?.textContent).toContain("Conversa comigo mesmo");

    // Conversa comigo mesmo: liga a Tess (o PUT leva o projeto).
    (view.root.querySelector(".wa-chat") as HTMLButtonElement).click();
    await waitFor(() => view.root.querySelector(`.wa-detail [data-bot="${BOT_TESS.id}"]`) !== null);
    expect(view.root.querySelector(".wa-scope")).toBeNull();
    const toggle = view.root.querySelector<HTMLInputElement>(
      `.wa-detail [data-bot="${BOT_TESS.id}"] input[type="checkbox"]`,
    ) as HTMLInputElement;
    expect(toggle.getAttribute("aria-label")).toBe("Falar com Tess · QA nesta conversa");
    toggle.click();
    await waitFor(() => server.state.links.length === 1);
    expect(server.calls.find((c) => c.method === "PUT")?.body).toEqual({ projectId: PROJECT_ID });

    // Aba de ligações: a linha e "Desligar".
    const tab = (label: string) =>
      [...view.root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((item) =>
        item.textContent?.includes(label),
      ) as HTMLButtonElement;
    tab("Falar com os bots").click();
    tab("Falar com os bots").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => view.root.querySelector(`[data-link="${chatId(1)}:${BOT_TESS.id}"]`) !== null);
    const row = view.root.querySelector(`[data-link="${chatId(1)}:${BOT_TESS.id}"]`) as HTMLElement;
    expect(row.textContent).toContain("Conversa comigo mesmo");
    expect(row.textContent).toContain("Tess · QA · Loja");
    button(row, "Desligar").click();
    await waitFor(() => server.state.links.length === 0);

    // Padrão por bot: só Bloqueado e Rascunho; PUT com a versão.
    tab("Padrão por bot").click();
    tab("Padrão por bot").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitFor(() => view.root.querySelector(`[data-default="${BOT_TESS.id}:${PROJECT_ID}"]`) !== null);
    const tessDefault = view.root.querySelector(`[data-default="${BOT_TESS.id}:${PROJECT_ID}"]`) as HTMLElement;
    expect(tessDefault.querySelector('[data-level="auto"]')).toBeNull();
    (tessDefault.querySelector('[data-level="draft"]') as HTMLButtonElement).click();
    await waitFor(() => view.root.textContent?.includes("Padrão salvo") === true);
    expect(server.calls.filter((c) => c.method === "PUT").at(-1)?.body).toEqual({ level: "draft", version: 0 });
  });

  test("teclado: setas, Home e End na lista; Enter abre; Esc fecha e devolve o foco", async () => {
    const server = whatsappServer({
      account: account("connected"),
      chats: [chat(1, "Ana"), chat(2, "Bruno"), chat(3, "Clara")],
    });
    const view = mountWhatsApp(server.transport);
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".wa-chat").length === 3);
    const rows = [...view.root.querySelectorAll<HTMLButtonElement>(".wa-chat")];
    rows[0]?.focus();
    press(rows[0] as HTMLButtonElement, "ArrowDown");
    expect(document.activeElement).toBe(rows[1] ?? null);
    press(rows[1] as HTMLButtonElement, "End");
    expect(document.activeElement).toBe(rows[2] ?? null);
    press(rows[2] as HTMLButtonElement, "ArrowUp");
    expect(document.activeElement).toBe(rows[1] ?? null);
    press(rows[1] as HTMLButtonElement, "Home");
    expect(document.activeElement).toBe(rows[0] ?? null);

    // Enter num botão é clique: abre a conversa e o foco vai ao título.
    rows[1]?.click();
    await waitFor(() => view.root.querySelector(".wa-detail") !== null);
    await settle();
    expect(rows[1]?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement?.textContent).toBe("Bruno");

    // Esc no painel fecha e devolve o foco à linha.
    press(view.root.querySelector(".wa-detail") as HTMLElement, "Escape");
    await waitFor(() => view.root.querySelector(".wa-detail") === null);
    await waitFor(() => document.activeElement === rows[1]);
    expect(document.activeElement).toBe(rows[1] ?? null);

    // Busca: o termo vai no alfabeto do proxy.
    const search = view.root.querySelector<HTMLInputElement>('input[type="search"]') as HTMLInputElement;
    type(search, "Cla ra");
    await waitFor(() => server.calls.some((c) => c.path.includes("query=Cla+ra")));
  });

  test("texto de terceiro com HTML aparece como texto, e rascunhos da conversa", async () => {
    const server = whatsappServer({
      account: account("connected"),
      chats: [chat(1, HOSTILE)],
      messages: {
        // Da mais nova para a mais antiga, como o servidor manda.
        [chatId(1)]: [
          message(3, "minha resposta", { fromMe: true }),
          message(2, HOSTILE, { senderName: HOSTILE }),
          message(1, "", { kind: "image" }),
        ],
      },
      scopes: { [chatId(1)]: [scope(BOT_TESS.id, "draft", 1)] },
    });
    const draft = {
      id: "d0000000-0000-4000-8000-000000000001",
      kind: "draft" as const,
      botId: BOT_TESS.id,
      projectId: PROJECT_ID,
      conversationId: "d0000000-0000-4000-8000-000000000002",
      version: 1,
      createdAt: "2026-12-16T10:00:00.000Z",
      external: true,
      state: "pending" as const,
      channelKind: "whatsapp" as const,
      target: chatId(1),
      body: HOSTILE,
    };
    const view = mountWhatsApp(server.transport, { drafts: [draft] });
    unmount = view.unmount;
    await waitFor(() => view.root.querySelectorAll(".wa-chat").length === 1);
    expect(view.root.querySelector(".wa-chat-name")?.textContent).toBe(HOSTILE);

    // Rascunho esperando: a linha acima das abas leva à conversa.
    await waitFor(() => view.root.querySelector(`[data-draft="${draft.id}"]`) !== null);
    expect(view.root.querySelector(`[data-draft="${draft.id}"]`)?.textContent).toContain("Tess · QA →");
    button(view.root, "Revisar").click();
    await waitFor(() => view.root.querySelectorAll(".wa-msg").length === 3);
    const detail = view.root.querySelector(".wa-detail") as HTMLElement;
    expect(detail.textContent).toContain(HOSTILE);
    expect(detail.textContent).toContain("[imagem]");
    expect(detail.textContent).toContain("Rascunhos para esta conversa");
    expect(detail.querySelector(`[data-decision-id="${draft.id}"]`)).not.toBeNull();
    // Mensagens em ordem: a mais antiga primeiro; as suas marcadas.
    const texts = [...detail.querySelectorAll(".wa-msg")].map((item) => item.getAttribute("data-message"));
    expect(texts).toEqual([message(1, "").id, message(2, "").id, message(3, "").id]);
    expect(detail.querySelector(".wa-msg.mine")?.textContent).toContain("Você");

    expect(view.root.querySelector("img, script")).toBeNull();
    await settle(20);
    expect((globalThis as { __pwned?: boolean }).__pwned).toBeUndefined();

    // Mensagem nova ao vivo recarrega a conversa aberta.
    const reads = server.calls.filter((c) => c.path.includes("/messages")).length;
    view.emit({
      v: 1,
      eventId: "e-chat",
      seq: 2,
      type: "whatsapp-chat.changed",
      at: "2026-12-16T10:00:00.000Z",
      data: { chatId: chatId(1), lastMessageAt: "2026-12-16T10:05:00.000Z" },
    });
    await waitFor(() => server.calls.filter((c) => c.path.includes("/messages")).length > reads);
  });
});
