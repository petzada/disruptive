/**
 * Página web da VPS (#160, spec M2-02, tela 19): login do dono, emissão de QR e código de pareamento e a lista de
 * aparelhos com "Tirar acesso". Servida pela própria imagem, na mesma origem da API, sem framework, fonte, ícone ou
 * script de terceiros. Toda a lógica de conta fica nas rotas de `/api/v1`; a página só as chama.
 */
import { Hono } from "hono";
import en from "../../../../packages/i18n/en.json" with { type: "json" };
import ptBR from "../../../../packages/i18n/pt-BR.json" with { type: "json" };
import type { AuthEnv } from "../auth/routes.ts";
import type { WebAssets } from "./assets.ts";
import { escapeHtml, jsonForScript, pickLocale, translate, type WebLocale, type WebMessages } from "./shared.ts";

const MESSAGES: Record<WebLocale, WebMessages> = { "pt-BR": ptBR.vpsWeb, en: en.vpsWeb };

/**
 * Nada de fora: script e estilo só da própria origem, sem `inline`, sem `eval`, sem moldura de outro site e sem
 * envio de formulário para outro lugar. O QR é desenhado no navegador, sem serviço externo.
 */
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

function securityHeaders(headers: Headers): void {
  headers.set("Content-Security-Policy", PAGE_CSP);
  headers.set("X-Frame-Options", "DENY");
  // `same-origin`, e não `no-referrer`: com `no-referrer` o Safari manda `Origin: null` até num POST da própria
  // origem, e o login e o pareamento são recusados (#349). Para fora do site continua sem referrer nenhum.
  headers.set("Referrer-Policy", "same-origin");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

/** HTML da página no idioma pedido. Textos fixos já vêm prontos; os dinâmicos vão no JSON de mensagens. */
export function renderPage(locale: WebLocale): string {
  const messages = MESSAGES[locale];
  const t = (key: string) => escapeHtml(translate(messages, key));
  return `<!doctype html>
<html lang="${locale}" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="robots" content="noindex, nofollow">
<title>${t("title")}</title>
<link rel="stylesheet" href="/assets/app.css">
<script type="application/json" id="messages">${jsonForScript({ locale, messages })}</script>
<script src="/assets/app.js" defer></script>
</head>
<body>
<main class="vw">
  <header class="vw-head">
    <h1 class="vw-title">${t("title")}</h1>
    <a href="/bots/">${t("openBots")}</a>
    <button type="button" class="btn btn-ghost btn-sm" id="logout" hidden>${t("logout")}</button>
  </header>
  <noscript><p class="notice warn">${t("noscript")}</p></noscript>
  <p class="notice" id="flash" role="status" hidden></p>

  <section class="card" id="login-view" aria-labelledby="login-title" hidden>
    <h2 id="login-title">${t("login.title")}</h2>
    <p class="muted">${t("lead")}</p>
    <form id="login-form" novalidate>
      <label class="field"><span>${t("login.email")}</span>
        <input class="input" id="email" type="email" name="email" autocomplete="username" required maxlength="254"></label>
      <label class="field"><span>${t("login.password")}</span>
        <input class="input" id="password" type="password" name="password" autocomplete="current-password" required maxlength="1024"></label>
      <p class="error" id="login-error" role="alert" hidden></p>
      <button type="submit" class="btn btn-primary" id="login-submit">${t("login.submit")}</button>
    </form>
  </section>

  <div id="owner-view" hidden>
    <section class="card" aria-labelledby="pair-title">
      <h2 id="pair-title">${t("pair.title")}</h2>
      <p class="muted">${t("pair.help")}</p>
      <p class="muted" id="pair-phone"></p>
      <div id="pair-result" hidden>
        <div class="pair-grid">
          <svg class="qr" id="qr" role="img" aria-label="${t("pair.qrLabel")}" xmlns="http://www.w3.org/2000/svg"></svg>
          <dl class="pair-data">
            <dt>${t("pair.origin")}</dt><dd class="mono" id="pair-origin"></dd>
            <dt>${t("pair.code")}</dt><dd class="mono pair-code" id="pair-code"></dd>
          </dl>
        </div>
        <p class="cap" id="pair-expires" aria-live="polite"></p>
        <button type="button" class="btn btn-ghost btn-sm" id="copy-qr">${t("pair.copyLink")}</button>
      </div>
      <p class="error" id="pair-error" role="alert" hidden></p>
      <button type="button" class="btn btn-primary" id="pair">${t("pair.action")}</button>
    </section>

    <section class="card" aria-labelledby="devices-title">
      <h2 id="devices-title">${t("devices.title")}</h2>
      <p class="error" id="devices-error" role="alert" hidden></p>
      <ul class="devices" id="devices"></ul>
      <p class="muted" id="devices-empty" hidden>${t("devices.empty")}</p>
      <button type="button" class="btn btn-secondary btn-sm" id="devices-more" hidden>${t("devices.more")}</button>
    </section>
  </div>

  <dialog class="dialog" id="revoke-dialog" aria-labelledby="revoke-text">
    <p id="revoke-text"></p>
    <div class="actions">
      <button type="button" class="btn btn-ghost" id="revoke-cancel" autofocus>${t("cancel")}</button>
      <button type="button" class="btn btn-danger" id="revoke-confirm">${t("devices.revoke")}</button>
    </div>
  </dialog>
</main>
</body>
</html>
`;
}

/** `GET /` e os dois arquivos da página. Só existe quando o login web está configurado. */
export function createWebRoutes(assets: WebAssets): Hono<AuthEnv> {
  const routes = new Hono<AuthEnv>();

  routes.get("/", (c) => {
    const locale = pickLocale(c.req.header("accept-language"));
    const response = c.html(renderPage(locale));
    securityHeaders(response.headers);
    response.headers.set("Content-Language", locale);
    response.headers.set("Vary", "Accept-Language");
    return response;
  });

  routes.get("/assets/app.js", (c) => {
    const response = c.body(assets.script, 200, { "Content-Type": "text/javascript; charset=utf-8" });
    securityHeaders(response.headers);
    return response;
  });

  routes.get("/assets/app.css", (c) => {
    const response = c.body(assets.style, 200, { "Content-Type": "text/css; charset=utf-8" });
    securityHeaders(response.headers);
    return response;
  });

  return routes;
}
