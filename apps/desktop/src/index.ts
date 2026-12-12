/**
 * Contrato entre a casca Tauri (`src-tauri`) e a web (`apps/web`).
 * Os nomes aqui precisam bater com o Rust.
 */
export const packageName = "@disruptive/desktop";

/** Esquema dos deep links (`disruptive://...`). */
export const DEEP_LINK_SCHEME = "disruptive";

/** Evento emitido à janela `main` quando chega um deep link com o app aberto. */
export const DEEP_LINK_EVENT = "deep-link";

export interface DeepLinkPayload {
  urls: string[];
}

/** `{ port, token }` do ade-server local (sidecar). O token é segredo: nunca vá para log. */
export interface AdeConnection {
  port: number;
  token: string;
}

/**
 * Emitido à janela quando o sidecar fica pronto: na abertura e depois de cada reinício.
 * Payload: `AdeConnection`. A porta e o token mudam a cada reinício, então reconecte com eles.
 */
export const ADE_READY_EVENT = "ade-ready";

/** Emitido quando o sidecar caiu e não voltou depois de 3 tentativas seguidas. */
export const ADE_FAILED_EVENT = "ade-failed";

export interface AdeFailedPayload {
  /** Motivo em pt-BR, para log e para a tela de erro. */
  reason: string;
}

/** Comandos próprios do app (`invoke(nome, args)`). */
export const DesktopCommand = {
  /** `{ account, value }` → `void`. Conta: `[A-Za-z0-9_:-]`, até 128. Valor: até 1280 caracteres UTF-16. */
  vaultSet: "vault_set",
  /** `{ account }` → `boolean`. O valor nunca volta ao webview. */
  vaultHas: "vault_has",
  /** `{ account }` → `boolean` (`false` se não havia nada). */
  vaultDelete: "vault_delete",
  /** `{ open, quit }` → `void`. Rótulos traduzidos do menu da bandeja. */
  traySetLabels: "tray_set_labels",
  /**
   * `{}` → `AdeConnection`. Se o sidecar está (re)iniciando, espera ele ficar pronto (até 75 s).
   * Rejeita com o motivo se ele desistiu (o mesmo do `ade-failed`).
   */
  adeConnection: "ade_connection",
  /**
   * `{}` → `boolean`. Se esta build tem a chave pública do updater (`plugins.updater.pubkey`).
   * Sem ela o plugin do updater não é registrado e a UI mostra "indisponível nesta build".
   */
  updaterEnabled: "updater_enabled",
  /**
   * `{}` → `boolean`. Se esta build atualiza pelo repositório privado, com o token de leitura
   * embutido no Rust (#139). O token nunca vem ao webview. Com `true`, a web usa os quatro
   * comandos abaixo no lugar do `check()` do plugin.
   */
  updaterPrivate: "updater_private",
  /** `{}` → `UpdateMetadata | null`. Procura a versão nova no último release. */
  updaterCheck: "updater_check",
  /** `{ onEvent: Channel<UpdateDownloadEvent> }` → `void`. Baixa e confere a assinatura. */
  updaterDownload: "updater_download",
  /** `{}` → `void`. Roda o instalador baixado (no Windows, fecha e reabre o app). */
  updaterInstall: "updater_install",
  /** `{}` → `void`. Descarta a atualização pendente. */
  updaterClose: "updater_close",
} as const;

/** Atualização achada pelo `updater_check` (o mesmo formato do `check()` do plugin). */
export interface UpdateMetadata {
  version: string;
  currentVersion: string;
  date: string | null;
  body: string | null;
}

export type DesktopCommandName = (typeof DesktopCommand)[keyof typeof DesktopCommand];
