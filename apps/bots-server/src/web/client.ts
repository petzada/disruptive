/**
 * Script da página web da VPS (#160). Roda no navegador do dono, na mesma origem da API: login com cookie de sessão
 * (HttpOnly, então nunca lido aqui), emissão de código e QR, lista e revogação de aparelhos. Nenhum token de
 * dispositivo passa por esta página, e nada sai para outra origem.
 */
import { encode } from "uqr";
import { formatPairingCode, pairingQrText, qrPath, translate, type WebMessages } from "./shared.ts";

interface Boot {
  locale: string;
  messages: WebMessages;
}

interface ApiError {
  code: string;
  retryAfterMs?: number;
}

interface Device {
  id: string;
  label: string;
  kind: string;
  lastSeenAt?: string;
}

const boot = JSON.parse(document.getElementById("messages")?.textContent ?? "{}") as Boot;
const t = (key: string, params?: Record<string, string | number>) => translate(boot.messages, key, params);

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`elemento ausente: ${id}`);
  return found as T;
}

function show(node: HTMLElement | SVGElement, visible: boolean): void {
  if (visible) node.removeAttribute("hidden");
  else node.setAttribute("hidden", "");
}

function setText(node: HTMLElement, text: string | undefined): void {
  node.textContent = text ?? "";
  show(node, text !== undefined && text !== "");
}

if (window.matchMedia("(prefers-color-scheme: dark)").matches) document.documentElement.dataset.theme = "dark";

/** Chama a API da mesma origem. Resposta fora do contrato vira `unavailable`. */
async function api<T>(method: string, path: string, body?: unknown): Promise<{ ok: true; data: T } | ApiError> {
  let response: Response;
  try {
    const init: RequestInit = { method, credentials: "same-origin", cache: "no-store", redirect: "error" };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    response = await fetch(`/api/v1${path}`, init);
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

const isError = <T>(result: { ok: true; data: T } | ApiError): result is ApiError => !("ok" in result);

const relative = new Intl.RelativeTimeFormat(boot.locale, { numeric: "auto" });
function relativeTime(iso: string): string | undefined {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return undefined;
  const seconds = Math.round((time - Date.now()) / 1000);
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["second", 60],
    ["minute", 60],
    ["hour", 24],
    ["day", 30],
    ["month", 12],
  ];
  let value = seconds;
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) return relative.format(value, unit);
    value = Math.round(value / size);
  }
  return relative.format(value, "year");
}

// ---- Estado da tela -------------------------------------------------------------------------------------------

function flash(text: string | undefined): void {
  setText(el("flash"), text);
}

function showLogin(message?: string): void {
  show(el("owner-view"), false);
  show(el("logout"), false);
  show(el("login-view"), true);
  setText(el("login-error"), message);
  clearPairing();
  el<HTMLInputElement>("email").focus();
}

function showOwner(): void {
  show(el("login-view"), false);
  show(el("owner-view"), true);
  show(el("logout"), true);
  el<HTMLInputElement>("password").value = "";
}

/** 401 depois do login: a sessão venceu ou foi encerrada. */
function sessionEnded(): void {
  flash(undefined);
  showLogin(t("sessionEnded"));
}

// ---- Login ----------------------------------------------------------------------------------------------------

function loginErrorText(error: ApiError): string {
  if (error.code === "rate_limited") {
    return t("login.rateLimited", { seconds: Math.max(1, Math.ceil((error.retryAfterMs ?? 1000) / 1000)) });
  }
  if (error.code === "forbidden") return t("login.forbidden");
  if (error.code === "unauthenticated" || error.code === "invalid_input") return t("login.failed");
  return t("login.unavailable");
}

el<HTMLFormElement>("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = el<HTMLButtonElement>("login-submit");
  const email = el<HTMLInputElement>("email").value.trim();
  const password = el<HTMLInputElement>("password").value;
  if (email === "" || password === "") {
    setText(el("login-error"), t("login.failed"));
    return;
  }
  submit.disabled = true;
  const result = await api<{ memberId: string }>("POST", "/session", { email, password });
  submit.disabled = false;
  if (isError(result)) {
    setText(el("login-error"), loginErrorText(result));
    return;
  }
  setText(el("login-error"), undefined);
  showOwner();
  void loadDevices(false);
});

el("logout").addEventListener("click", async () => {
  await api("DELETE", "/session");
  flash(undefined);
  showLogin();
});

// ---- Pareamento -----------------------------------------------------------------------------------------------

let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let currentQrText: string | undefined;

function clearPairing(): void {
  if (expiryTimer !== undefined) clearTimeout(expiryTimer);
  expiryTimer = undefined;
  currentQrText = undefined;
  el("qr").replaceChildren();
  show(el("pair-result"), false);
  el("pair").textContent = t("pair.action");
}

function drawQr(text: string): void {
  const svg = el("qr");
  const margin = 2;
  const { data, size } = encode(text, { ecc: "M", border: 0 });
  const full = size + margin * 2;
  svg.setAttribute("viewBox", `0 0 ${full} ${full}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  const ns = "http://www.w3.org/2000/svg";
  const background = document.createElementNS(ns, "rect");
  background.setAttribute("width", String(full));
  background.setAttribute("height", String(full));
  background.setAttribute("class", "qr-bg");
  const modules = document.createElementNS(ns, "path");
  modules.setAttribute("d", qrPath(data, margin));
  modules.setAttribute("class", "qr-fg");
  svg.replaceChildren(background, modules);
}

el("pair").addEventListener("click", async () => {
  const button = el<HTMLButtonElement>("pair");
  button.disabled = true;
  setText(el("pair-error"), undefined);
  const result = await api<{ code: string; expiresAt: string }>("POST", "/pairings");
  button.disabled = false;
  if (isError(result)) {
    if (result.code === "unauthenticated") return sessionEnded();
    setText(
      el("pair-error"),
      result.code === "rate_limited"
        ? t("login.rateLimited", { seconds: Math.max(1, Math.ceil((result.retryAfterMs ?? 1000) / 1000)) })
        : t("pair.failed"),
    );
    return;
  }
  clearPairing();
  const { code, expiresAt } = result.data;
  const origin = window.location.origin;
  currentQrText = pairingQrText(origin, code);
  drawQr(currentQrText);
  el("pair-origin").textContent = origin;
  el("pair-code").textContent = formatPairingCode(code);
  const expires = Date.parse(expiresAt);
  const time = new Intl.DateTimeFormat(boot.locale, { timeStyle: "short" }).format(expires);
  el("pair-expires").textContent = t("pair.expires", { time });
  show(el("pair-result"), true);
  button.textContent = t("pair.again");
  // O código vale uma vez e por pouco tempo: ao vencer, some da tela.
  expiryTimer = setTimeout(
    () => {
      clearPairing();
      setText(el("pair-error"), t("pair.expired"));
    },
    Math.max(0, expires - Date.now()),
  );
  // Um aparelho novo aparece na lista quando o código é usado.
  setTimeout(() => void loadDevices(false), 2000);
});

el("copy-qr").addEventListener("click", async () => {
  if (currentQrText === undefined) return;
  try {
    await navigator.clipboard.writeText(currentQrText);
    flash(t("pair.copied"));
  } catch {
    // Sem permissão de área de transferência: nada a fazer, o código segue na tela.
  }
});

// ---- Aparelhos ------------------------------------------------------------------------------------------------

let devices: Device[] = [];
let nextCursor: string | null = null;
let pendingRevoke: Device | undefined;

function renderDevices(): void {
  const list = el("devices");
  const rows = devices.map((device) => {
    const item = document.createElement("li");
    item.className = "device";
    const meta = document.createElement("div");
    meta.className = "device-meta";
    const name = document.createElement("b");
    name.textContent = device.label;
    const detail = document.createElement("span");
    detail.className = "cap";
    const seen = device.lastSeenAt === undefined ? undefined : relativeTime(device.lastSeenAt);
    const kind = device.kind === "desktop" || device.kind === "pwa" ? t(`devices.kind.${device.kind}`) : device.kind;
    detail.textContent = `${kind} · ${seen === undefined ? t("devices.never") : t("devices.seen", { time: seen })}`;
    meta.append(name, detail);
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "btn btn-ghost btn-sm";
    revoke.textContent = t("devices.revoke");
    revoke.setAttribute("aria-label", t("devices.revokeNamed", { label: device.label }));
    revoke.addEventListener("click", () => askRevoke(device));
    item.append(meta, revoke);
    return item;
  });
  list.replaceChildren(...rows);
  show(el("devices-empty"), devices.length === 0);
  show(el("devices-more"), nextCursor !== null);
}

async function loadDevices(more: boolean): Promise<boolean> {
  const query = more && nextCursor !== null ? `?after=${encodeURIComponent(nextCursor)}` : "";
  const result = await api<{ items: Device[]; nextCursor: string | null }>("GET", `/devices${query}`);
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
}

el("devices-more").addEventListener("click", () => void loadDevices(true));

function askRevoke(device: Device): void {
  pendingRevoke = device;
  el("revoke-text").textContent = t("devices.confirm", { label: device.label });
  el<HTMLDialogElement>("revoke-dialog").showModal();
}

el("revoke-cancel").addEventListener("click", () => el<HTMLDialogElement>("revoke-dialog").close());

el("revoke-confirm").addEventListener("click", async () => {
  const device = pendingRevoke;
  el<HTMLDialogElement>("revoke-dialog").close();
  if (device === undefined) return;
  pendingRevoke = undefined;
  const result = await api("DELETE", `/devices/${encodeURIComponent(device.id)}`);
  if (isError(result) && result.code === "unauthenticated") return sessionEnded();
  if (isError(result) && result.code !== "not_found") {
    setText(el("devices-error"), t("devices.failed"));
    return;
  }
  flash(t("devices.revoked", { label: device.label }));
  await loadDevices(false);
});

// ---- Início ---------------------------------------------------------------------------------------------------

// Sem rota "quem sou eu": a lista de aparelhos responde 401 sem sessão.
void (async () => {
  const result = await api<{ items: Device[]; nextCursor: string | null }>("GET", "/devices");
  if (isError(result)) {
    showLogin(result.code === "unauthenticated" ? undefined : t("login.unavailable"));
    return;
  }
  showOwner();
  devices = result.data.items;
  nextCursor = result.data.nextCursor;
  renderDevices();
})();
