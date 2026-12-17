/**
 * Normaliza a origem HTTPS configurada para a web do dono (`BOTS_WEB_ORIGIN`). Aceita só `https://host[:porta]`,
 * sem caminho, consulta, fragmento ou credenciais. Retorna `null` se a forma for inválida.
 */
export function parseWebOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "" || url.pathname !== "/") return null;
  // Rejeita também `https://host/` com barra ou maiúsculas escritas diferente da forma canônica do navegador.
  if (value !== url.origin && value !== `${url.origin}/`) return null;
  return url.origin;
}

/**
 * Confere se uma requisição de navegador veio da origem configurada. Compara o cabeçalho `Origin` com o valor
 * explícito da configuração, nunca com `Host` ou `X-Forwarded-*`, que o cliente controla. Sem origem
 * configurada ou sem `Origin`, recusa. `Sec-Fetch-Site`, quando presente, precisa ser `same-origin`.
 */
export function isAllowedOrigin(headers: Headers, allowedOrigin: string | undefined): boolean {
  if (allowedOrigin === undefined) return false;
  const origin = headers.get("origin");
  if (origin === null || origin !== allowedOrigin) return false;
  const site = headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}

/**
 * Para quem se autentica por token (dispositivo) ou ticket, não por cookie: pedido de navegador (com `Origin`) só
 * da origem configurada; sem `Origin` é o transporte nativo do desktop ou um GET do próprio site, e passa. Um
 * navegador só manda `Authorization` ou abre WebSocket de outro site levando `Origin`.
 */
export function originAcceptable(headers: Headers, allowedOrigin: string | undefined): boolean {
  if (headers.get("origin") === null) return true;
  return isAllowedOrigin(headers, allowedOrigin);
}

/**
 * Só para `POST /api/v1/devices` (troca do código de pareamento pelo token, #349). Além do que `originAcceptable`
 * aceita, aceita `Origin: null`, que o Safari manda num POST da própria origem quando a política de referrer do
 * documento é `no-referrer` (e em alguns contextos de PWA). A rota não lê cookie nem `Authorization`: a única prova
 * é o código de uso único, com limite de tentativas, e um pedido sem `Origin` (curl, desktop) já passa. Aceitar
 * `null` aqui não abre nada que já não estivesse aberto. Se vier `Sec-Fetch-Site`, ele ainda precisa ser
 * `same-origin`. Nunca use em rota autenticada por sessão ou token.
 */
export function pairingClaimOriginAcceptable(headers: Headers, allowedOrigin: string | undefined): boolean {
  if (headers.get("origin") !== "null") return originAcceptable(headers, allowedOrigin);
  if (allowedOrigin === undefined) return false;
  const site = headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}
