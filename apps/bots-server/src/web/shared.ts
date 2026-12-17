/**
 * Partes puras da página web da VPS (#160), usadas pelo servidor e pelo script do navegador. Sem DOM e sem rede.
 */

export type WebLocale = "pt-BR" | "en";

/** Árvore de mensagens (o grupo `vpsWeb` de `packages/i18n`). */
export interface WebMessages {
  readonly [key: string]: string | WebMessages;
}

/**
 * Escolhe o idioma pelo `Accept-Language`, na ordem de preferência de quem pede. pt-BR é o padrão (ADR 0009).
 * Só lê o prefixo de cada etiqueta; pesos `q` fora do padrão são ignorados.
 */
export function pickLocale(header: string | null | undefined): WebLocale {
  if (header === null || header === undefined) return "pt-BR";
  const tags = header
    .slice(0, 512)
    .split(",")
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params.map((p) => /^\s*q=([01](?:\.\d{1,3})?)\s*$/.exec(p)?.[1]).find((v) => v !== undefined);
      return { tag: tag.trim().toLowerCase(), q: q === undefined ? 1 : Number(q), index };
    })
    .filter((entry) => entry.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const { tag } of tags) {
    if (tag === "pt" || tag.startsWith("pt-")) return "pt-BR";
    if (tag === "en" || tag.startsWith("en-")) return "en";
  }
  return "pt-BR";
}

/** Busca `a.b.c` na árvore e troca `{nome}` pelos parâmetros. Chave ausente volta como a própria chave. */
export function translate(messages: WebMessages, key: string, params?: Record<string, string | number>): string {
  let node: string | WebMessages | undefined = messages;
  for (const part of key.split(".")) {
    if (node === undefined || typeof node === "string") return key;
    node = node[part];
  }
  if (typeof node !== "string") return key;
  if (params === undefined) return node;
  return node.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/** `12345678` → `1234 5678`, igual à tela do desktop. */
export function formatPairingCode(code: string): string {
  return /^[0-9]{8}$/.test(code) ? `${code.slice(0, 4)} ${code.slice(4)}` : code;
}

/**
 * Conteúdo do QR (#351): o link `https://host/bots/#pair=<código>`, igual a `encodePairingLink` de
 * `packages/contracts` (um teste confere). A câmera do celular abre o PWA já no pareamento, e o código fica no
 * fragmento, que o navegador não manda ao servidor. O servidor não importa o pacote de contratos para não levar o
 * Effect à imagem.
 */
export function pairingQrText(origin: string, code: string): string {
  return `${phoneAddress(origin)}#pair=${code}`;
}

/** Endereço que o celular abre: o PWA do Serve, em `/bots/`. */
export function phoneAddress(origin: string): string {
  return `${origin}/bots/`;
}

/** Caminho SVG (`d`) com um quadrado 1×1 por módulo escuro, deslocado pela margem. */
export function qrPath(modules: ReadonlyArray<ReadonlyArray<boolean>>, margin = 0): string {
  const parts: string[] = [];
  modules.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) parts.push(`M${x + margin} ${y + margin}h1v1h-1z`);
    });
  });
  return parts.join("");
}

/** Serializa JSON para dentro de `<script type="application/json">` sem fechar a tag nem abrir comentário. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Escapa texto para HTML (conteúdo e atributos entre aspas duplas). */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
