/**
 * Login do Claude Code de um bot pelo app (#350; ADR 0004 "logado no container por código de dispositivo"; contrato
 * `POST /bots/:id/login`). O login é por bot: cada container tem o próprio `~/.claude` no volume do bot.
 *
 * - O runner roda `claude auth login --claudeai` dentro do container, lê a URL de autorização e espera o código.
 * - A URL é dado de terceiro: só passa se for `https://` de um host da Anthropic, sem usuário, senha nem porta.
 * - O código que o dono cola volta ao processo pelo stdin. Ele nunca vai para o modelo, log, evento nem resposta.
 * - Os tokens OAuth ficam só no volume do bot (`.credentials.json`), escritos pela própria CLI.
 */
import * as Schema from "effect/Schema";

/**
 * - `awaiting_code`: a CLI mostrou a URL e espera o código;
 * - `ok`: o bot entrou;
 * - `failed`: o código foi recusado, venceu ou a CLI saiu sem login;
 * - `unavailable`: sem container conectado, sem CLI ou sem resposta a tempo.
 */
export const ClaudeLoginState = Schema.Literals(["awaiting_code", "ok", "failed", "unavailable"]);
export type ClaudeLoginState = typeof ClaudeLoginState.Type;

/** Maior URL de autorização aceita. */
export const CLAUDE_LOGIN_URL_MAX = 4096;

/** Hosts da Anthropic que podem aparecer na URL de autorização (o próprio domínio ou um subdomínio). */
export const CLAUDE_LOGIN_HOSTS = ["claude.ai", "claude.com", "anthropic.com"] as const;

/** `https://` de um host da Anthropic, sem credenciais nem porta, só ASCII visível. */
export function isClaudeAuthUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > CLAUDE_LOGIN_URL_MAX || !/^[\x21-\x7e]+$/.test(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return false;
  const host = url.hostname.toLowerCase();
  return CLAUDE_LOGIN_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/** URL de autorização já conferida. */
export const ClaudeLoginUrl = Schema.String.check(
  Schema.isMaxLength(CLAUDE_LOGIN_URL_MAX),
  Schema.makeFilter((value: string) => isClaudeAuthUrl(value) || "url de login inválida"),
);

/** O código colado pelo dono: ASCII visível, sem espaço nem quebra de linha (nada além dele chega ao stdin). */
export const ClaudeLoginCode = Schema.String.check(Schema.isPattern(/^[\x21-\x7e]{8,2048}$/));

/** Resposta de `POST /bots/:id/login` e de `POST /bots/:id/login/code`. `url` só vem com `awaiting_code`. */
export const ClaudeLoginResult = Schema.Struct({
  state: ClaudeLoginState,
  url: Schema.optionalKey(ClaudeLoginUrl),
});
export type ClaudeLoginResult = typeof ClaudeLoginResult.Type;

/** Corpo de `POST /bots/:id/login/code`. */
export const ClaudeLoginCodeRequest = Schema.Struct({ code: ClaudeLoginCode });
export type ClaudeLoginCodeRequest = typeof ClaudeLoginCodeRequest.Type;

export const decodeClaudeLoginResult = Schema.decodeUnknownSync(ClaudeLoginResult);
export const decodeClaudeLoginCodeRequest = Schema.decodeUnknownOption(ClaudeLoginCodeRequest, {
  onExcessProperty: "error",
});

/** Resultado consistente: `url` só com `awaiting_code`, e sempre com ele. */
export function claudeLoginResult(state: ClaudeLoginState, url?: string): ClaudeLoginResult {
  if (state === "awaiting_code")
    return url !== undefined && isClaudeAuthUrl(url) ? { state, url } : { state: "failed" };
  return { state };
}
