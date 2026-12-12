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
} as const;

export type DesktopCommandName = (typeof DesktopCommand)[keyof typeof DesktopCommand];
