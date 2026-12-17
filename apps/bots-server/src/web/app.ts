/**
 * Comportamento da página web da VPS (#160). Roda no navegador do dono, na mesma origem da API: login com cookie
 * de sessão (HttpOnly, nunca lido aqui), emissão de código e QR, lista e revogação de aparelhos. Nenhum token de
 * dispositivo passa por esta página, e nada sai para outra origem.
 *
 * Tudo o que vem do ambiente (documento, `fetch`, relógio) chega em `PageEnv`, para os testes controlarem.
 * Cada sessão tem uma época: sair, entrar ou perder a sessão troca a época, e respostas da época anterior que
 * chegam tarde são descartadas, sem ressuscitar código, QR ou lista na tela.
 */
import { encode } from "uqr";
import { formatPairingCode, pairingQrText, phoneAddress, qrPath, translate, type WebMessages } from "./shared.ts";

export interface PageEnv {
  readonly document: Document;
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** Origem da página (a mesma da API), que vai no QR. */
  readonly origin: string;
  readonly now: () => number;
  readonly setTimeout: (run: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly writeClipboard?: ((text: string) => Promise<void>) | undefined;
  readonly prefersDark?: boolean;
}

interface Boot {
  locale: string;
  messages: WebMessages;
}

interface ApiError {
  code: string;
  retryAfterMs?: number;
}

type ApiResult<T> = { ok: true; data: T } | ApiError;

interface Device {
  id: string;
  label: string;
  kind: string;
  lastSeenAt?: string;
}

interface DevicePage {
  items: Device[];
  nextCursor: string | null;
}

const isError = <T>(result: ApiResult<T>): result is ApiError => !("ok" in result);
const SVG_NS = "http://www.w3.org/2000/svg";
/** Depois de emitir um código, a lista é recarregada para mostrar o aparelho novo. */
const RELOAD_AFTER_PAIRING_MS = 2000;

export interface Page {
  /** A época atual; muda a cada login, saída ou sessão perdida. */
  readonly epoch: () => number;
  /** Termina quando a primeira consulta (há sessão?) foi tratada. */
  readonly ready: Promise<void>;
}

export function startPage(env: PageEnv): Page {
  const doc = env.document;
  const boot = JSON.parse(doc.getElementById("messages")?.textContent ?? "{}") as Boot;
  const t = (key: string, params?: Record<string, string | number>) => translate(boot.messages, key, params);

  const el = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const found = doc.getElementById(id);
    if (found === null) throw new Error(`elemento ausente: ${id}`);
    return found as T;
  };
  const show = (node: Element, visible: boolean) => {
    if (visible) node.removeAttribute("hidden");
    else node.setAttribute("hidden", "");
  };
  const setText = (node: HTMLElement, text: string | undefined) => {
    node.textContent = text ?? "";
    show(node, text !== undefined && text !== "");
  };

  if (env.prefersDark === true) doc.documentElement.dataset.theme = "dark";
  // O celular usa o PWA do Serve, em `/bots/` (#351): a página diz o endereço e que dá para instalar.
  el("pair-phone").textContent = t("pair.phone", { address: phoneAddress(env.origin) });

  let epoch = 0;
  const nextEpoch = () => {
    epoch += 1;
    return epoch;
  };

  /** Chama a API da mesma origem. Resposta fora do contrato vira `unavailable`. */
  async function api<T>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
    let response: Response;
    try {
      // `referrerPolicy: same-origin` garante que o Safari mande a origem certa, e não `Origin: null` (#349).
      const init: RequestInit = {
        method,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "same-origin",
      };
      if (body !== undefined) {
        init.headers = { "Content-Type": "application/json" };
        init.body = JSON.stringify(body);
      }
      response = await env.fetch(`/api/v1${path}`, init);
    } catch {
      return { code: "unavailable" };
    }
    if (response.status === 204) return { ok: true, data: undefined as T };
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return { code: "unavailable" };
    }
    if (response.ok) return { ok: true, data: parsed as T };
    const error = (parsed as { error?: { code?: unknown; retryAfterMs?: unknown } } | null)?.error;
    const failure: ApiError = { code: typeof error?.code === "string" ? error.code : "unavailable" };
    if (typeof error?.retryAfterMs === "number") failure.retryAfterMs = error.retryAfterMs;
    return failure;
  }

  const relative = new Intl.RelativeTimeFormat(boot.locale, { numeric: "auto" });
  const relativeTime = (iso: string): string | undefined => {
    const time = Date.parse(iso);
    if (Number.isNaN(time)) return undefined;
    let value = Math.round((time - env.now()) / 1000);
    const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
      ["second", 60],
      ["minute", 60],
      ["hour", 24],
      ["day", 30],
      ["month", 12],
    ];
    for (const [unit, size] of steps) {
      if (Math.abs(value) < size) return relative.format(value, unit);
      value = Math.round(value / size);
    }
    return relative.format(value, "year");
  };
  const retryText = (error: ApiError) =>
    t("login.rateLimited", { seconds: Math.max(1, Math.ceil((error.retryAfterMs ?? 1000) / 1000)) });

  // ---- Avisos e telas -----------------------------------------------------------------------------------------

  const flash = (text: string | undefined, tone: "ok" | "warn" = "ok") => {
    const node = el("flash");
    node.classList.toggle("warn", tone === "warn");
    node.setAttribute("role", tone === "warn" ? "alert" : "status");
    setText(node, text);
  };

  let expiryTimer: unknown;
  let reloadTimer: unknown;
  let currentQrText: string | undefined;
  let devices: Device[] = [];
  let nextCursor: string | null = null;
  let pendingRevoke: Device | undefined;
  let deviceRequest = 0;

  const stopTimers = () => {
    if (expiryTimer !== undefined) env.clearTimeout(expiryTimer);
    if (reloadTimer !== undefined) env.clearTimeout(reloadTimer);
    expiryTimer = undefined;
    reloadTimer = undefined;
  };

  /** Tira o código e o QR do DOM, não só da vista. */
  const clearPairing = () => {
    if (expiryTimer !== undefined) env.clearTimeout(expiryTimer);
    expiryTimer = undefined;
    currentQrText = undefined;
    el("qr").replaceChildren();
    el("qr").removeAttribute("viewBox");
    el("pair-code").textContent = "";
    el("pair-origin").textContent = "";
    el("pair-expires").textContent = "";
    show(el("pair-result"), false);
    el("pair").textContent = t("pair.action");
  };

  const closeDialog = () => {
    const dialog = el<HTMLDialogElement>("revoke-dialog");
    if (dialog.open) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
    pendingRevoke = undefined;
    el("revoke-text").textContent = "";
  };

  /** Tudo o que é da sessão sai da tela: código, QR, lista, diálogo, senha, erros e temporizadores. */
  const clearSensitive = () => {
    stopTimers();
    clearPairing();
    closeDialog();
    devices = [];
    nextCursor = null;
    deviceRequest += 1;
    el("devices").replaceChildren();
    show(el("devices-empty"), false);
    show(el("devices-more"), false);
    setText(el("devices-error"), undefined);
    setText(el("pair-error"), undefined);
    el<HTMLInputElement>("password").value = "";
  };

  const showLogin = (message?: string) => {
    clearSensitive();
    show(el("owner-view"), false);
    show(el("logout"), false);
    show(el("login-view"), true);
    setText(el("login-error"), message);
    el<HTMLInputElement>("email").focus();
  };

  const showOwner = () => {
    show(el("login-view"), false);
    show(el("owner-view"), true);
    show(el("logout"), true);
    el<HTMLButtonElement>("logout").disabled = false;
    el<HTMLInputElement>("password").value = "";
  };

  /** 401 depois do login: a sessão venceu ou foi encerrada. */
  const sessionEnded = () => {
    nextEpoch();
    flash(undefined);
    showLogin(t("sessionEnded"));
  };

  // ---- Login e saída ------------------------------------------------------------------------------------------

  const loginErrorText = (error: ApiError) => {
    if (error.code === "rate_limited") return retryText(error);
    if (error.code === "forbidden") return t("login.forbidden");
    if (error.code === "unauthenticated" || error.code === "invalid_input") return t("login.failed");
    return t("login.unavailable");
  };

  el<HTMLFormElement>("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = el<HTMLButtonElement>("login-submit");
    const email = el<HTMLInputElement>("email").value.trim();
    const password = el<HTMLInputElement>("password").value;
    if (email === "" || password === "") {
      setText(el("login-error"), t("login.failed"));
      return;
    }
    const mine = epoch;
    submit.disabled = true;
    const result = await api<{ memberId: string }>("POST", "/session", { email, password });
    submit.disabled = false;
    if (mine !== epoch) return;
    if (isError(result)) {
      el<HTMLInputElement>("password").value = "";
      setText(el("login-error"), loginErrorText(result));
      return;
    }
    nextEpoch();
    setText(el("login-error"), undefined);
    flash(undefined);
    showOwner();
    void loadDevices(false);
  });

  el("logout").addEventListener("click", async () => {
    const button = el<HTMLButtonElement>("logout");
    // A partir daqui nada da sessão volta à tela, saia ela ou não.
    const mine = nextEpoch();
    clearSensitive();
    show(el("owner-view"), false);
    flash(undefined);
    button.disabled = true;
    const result = await api("DELETE", "/session");
    if (mine !== epoch) return;
    button.disabled = false;
    // Só afirma a saída com o servidor confirmando, ou sem sessão para encerrar.
    if (!isError(result) || result.code === "unauthenticated") {
      showLogin();
      return;
    }
    flash(t("logoutFailed"), "warn");
    show(button, true);
    button.focus();
  });

  // ---- Pareamento ---------------------------------------------------------------------------------------------

  const drawQr = (text: string) => {
    const svg = el("qr");
    const margin = 2;
    const { data, size } = encode(text, { ecc: "M", border: 0 });
    const full = size + margin * 2;
    svg.setAttribute("viewBox", `0 0 ${full} ${full}`);
    svg.setAttribute("shape-rendering", "crispEdges");
    const background = doc.createElementNS(SVG_NS, "rect");
    background.setAttribute("width", String(full));
    background.setAttribute("height", String(full));
    background.setAttribute("class", "qr-bg");
    const modules = doc.createElementNS(SVG_NS, "path");
    modules.setAttribute("d", qrPath(data, margin));
    modules.setAttribute("class", "qr-fg");
    svg.replaceChildren(background, modules);
  };

  el("pair").addEventListener("click", async () => {
    const button = el<HTMLButtonElement>("pair");
    const mine = epoch;
    button.disabled = true;
    setText(el("pair-error"), undefined);
    const result = await api<{ code: string; expiresAt: string }>("POST", "/pairings");
    button.disabled = false;
    if (mine !== epoch) return;
    if (isError(result)) {
      if (result.code === "unauthenticated") return sessionEnded();
      setText(el("pair-error"), result.code === "rate_limited" ? retryText(result) : t("pair.failed"));
      return;
    }
    clearPairing();
    const { code, expiresAt } = result.data;
    const expires = Date.parse(expiresAt);
    if (!/^[0-9]{8}$/.test(code) || Number.isNaN(expires)) {
      setText(el("pair-error"), t("pair.failed"));
      return;
    }
    currentQrText = pairingQrText(env.origin, code);
    drawQr(currentQrText);
    el("pair-origin").textContent = env.origin;
    el("pair-code").textContent = formatPairingCode(code);
    const time = new Intl.DateTimeFormat(boot.locale, { timeStyle: "short" }).format(expires);
    el("pair-expires").textContent = t("pair.expires", { time });
    show(el("pair-result"), true);
    button.textContent = t("pair.again");
    // O código vale uma vez e por pouco tempo: ao vencer, sai da tela.
    expiryTimer = env.setTimeout(
      () => {
        if (mine !== epoch) return;
        clearPairing();
        setText(el("pair-error"), t("pair.expired"));
      },
      Math.max(0, expires - env.now()),
    );
    if (reloadTimer !== undefined) env.clearTimeout(reloadTimer);
    reloadTimer = env.setTimeout(() => {
      reloadTimer = undefined;
      if (mine === epoch) void loadDevices(false);
    }, RELOAD_AFTER_PAIRING_MS);
  });

  el("copy-qr").addEventListener("click", async () => {
    const text = currentQrText;
    if (text === undefined || env.writeClipboard === undefined) return;
    try {
      await env.writeClipboard(text);
      flash(t("pair.copied"));
    } catch {
      // Sem permissão de área de transferência: o código segue na tela.
    }
  });

  // ---- Aparelhos ----------------------------------------------------------------------------------------------

  const renderDevices = () => {
    const rows = devices.map((device) => {
      const item = doc.createElement("li");
      item.className = "device";
      const meta = doc.createElement("div");
      meta.className = "device-meta";
      const name = doc.createElement("b");
      name.textContent = device.label;
      const detail = doc.createElement("span");
      detail.className = "cap";
      const seen = device.lastSeenAt === undefined ? undefined : relativeTime(device.lastSeenAt);
      const kind = device.kind === "desktop" || device.kind === "pwa" ? t(`devices.kind.${device.kind}`) : device.kind;
      detail.textContent = `${kind} · ${seen === undefined ? t("devices.never") : t("devices.seen", { time: seen })}`;
      meta.append(name, detail);
      const revoke = doc.createElement("button");
      revoke.type = "button";
      revoke.className = "btn btn-ghost btn-sm";
      revoke.textContent = t("devices.revoke");
      revoke.setAttribute("aria-label", t("devices.revokeNamed", { label: device.label }));
      revoke.addEventListener("click", () => askRevoke(device));
      item.append(meta, revoke);
      return item;
    });
    el("devices").replaceChildren(...rows);
    show(el("devices-empty"), devices.length === 0);
    show(el("devices-more"), nextCursor !== null);
  };

  /** Aplica uma página da lista. `false` quando a sessão acabou. */
  const applyDevices = (result: ApiResult<DevicePage>, more: boolean): boolean => {
    if (isError(result)) {
      if (result.code === "unauthenticated") {
        sessionEnded();
        return false;
      }
      setText(el("devices-error"), t("devices.failed"));
      return true;
    }
    setText(el("devices-error"), undefined);
    devices = more ? [...devices, ...result.data.items] : result.data.items;
    nextCursor = result.data.nextCursor;
    renderDevices();
    return true;
  };

  async function loadDevices(more: boolean): Promise<void> {
    const mine = epoch;
    const request = ++deviceRequest;
    const query = more && nextCursor !== null ? `?after=${encodeURIComponent(nextCursor)}` : "";
    const result = await api<DevicePage>("GET", `/devices${query}`);
    // Saída, novo login ou pedido mais novo no meio: esta resposta é velha.
    if (mine !== epoch || request !== deviceRequest) return;
    applyDevices(result, more);
  }

  el("devices-more").addEventListener("click", () => void loadDevices(true));

  function askRevoke(device: Device): void {
    pendingRevoke = device;
    el("revoke-text").textContent = t("devices.confirm", { label: device.label });
    const dialog = el<HTMLDialogElement>("revoke-dialog");
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }

  el("revoke-cancel").addEventListener("click", closeDialog);

  el("revoke-confirm").addEventListener("click", async () => {
    const device = pendingRevoke;
    closeDialog();
    if (device === undefined) return;
    const mine = epoch;
    const result = await api("DELETE", `/devices/${encodeURIComponent(device.id)}`);
    if (mine !== epoch) return;
    if (isError(result) && result.code === "unauthenticated") return sessionEnded();
    if (isError(result) && result.code !== "not_found") {
      setText(el("devices-error"), t("devices.failed"));
      return;
    }
    flash(t("devices.revoked", { label: device.label }));
    await loadDevices(false);
  });

  // ---- Início -------------------------------------------------------------------------------------------------

  // Sem rota "quem sou eu": a lista de aparelhos responde 401 sem sessão.
  const ready = (async () => {
    const mine = epoch;
    const request = ++deviceRequest;
    const result = await api<DevicePage>("GET", "/devices");
    if (mine !== epoch || request !== deviceRequest) return;
    if (isError(result)) {
      showLogin(result.code === "unauthenticated" ? undefined : t("login.unavailable"));
      return;
    }
    nextEpoch();
    showOwner();
    applyDevices(result, false);
  })();

  return { epoch: () => epoch, ready };
}
