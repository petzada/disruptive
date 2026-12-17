import { beforeAll, describe, expect, test } from "bun:test";
import { encode } from "uqr";
import { decodePairingText, encodePairingLink } from "../../../../packages/contracts/src/bots/devices.ts";
import { createApp } from "../app.ts";
import type { SqlClient } from "../db/client.ts";
import { testHasher } from "../testing/hasher.ts";
import { buildWebAssets, type WebAssets } from "./assets.ts";
import { PAGE_CSP, renderPage } from "./page.ts";
import {
  escapeHtml,
  formatPairingCode,
  jsonForScript,
  pairingQrText,
  phoneAddress,
  pickLocale,
  qrPath,
  translate,
} from "./shared.ts";

const ORIGIN = "https://bots.example.ts.net";

describe("partes puras da página", () => {
  test("idioma pelo Accept-Language, pt-BR por padrão", () => {
    expect(pickLocale(undefined)).toBe("pt-BR");
    expect(pickLocale("")).toBe("pt-BR");
    expect(pickLocale("en-US,en;q=0.9")).toBe("en");
    expect(pickLocale("pt-BR,pt;q=0.9,en;q=0.8")).toBe("pt-BR");
    expect(pickLocale("fr-FR, en;q=0.5")).toBe("en");
    expect(pickLocale("en;q=0.2, pt;q=0.8")).toBe("pt-BR");
    expect(pickLocale("de, fr")).toBe("pt-BR");
    expect(pickLocale("en;q=0")).toBe("pt-BR");
  });

  test("traduz com parâmetros e devolve a chave quando falta", () => {
    const messages = { a: { b: "Olá {nome}, {n} s" } };
    expect(translate(messages, "a.b", { nome: "dono", n: 3 })).toBe("Olá dono, 3 s");
    expect(translate(messages, "a.c")).toBe("a.c");
    expect(translate(messages, "a")).toBe("a");
  });

  test("conteúdo do QR: o link do PWA igual ao do contrato e legível de volta (#351)", () => {
    const text = pairingQrText(ORIGIN, "12345678");
    expect(text).toBe(encodePairingLink(ORIGIN, "12345678"));
    expect(text).toBe(`${ORIGIN}/bots/#pair=12345678`);
    expect(decodePairingText(text)).toEqual({ origin: ORIGIN, code: "12345678" });
    expect(phoneAddress(ORIGIN)).toBe(`${ORIGIN}/bots/`);
    expect(formatPairingCode("12345678")).toBe("1234 5678");
    expect(formatPairingCode("123")).toBe("123");
  });

  test("o caminho do QR desenha um quadrado por módulo escuro", () => {
    expect(
      qrPath(
        [
          [true, false],
          [false, true],
        ],
        2,
      ),
    ).toBe("M2 2h1v1h-1zM3 3h1v1h-1z");
    // O QR de um pareamento cabe com folga numa versão pequena, legível pela câmera.
    const { size, data } = encode(pairingQrText(ORIGIN, "87654321"), { ecc: "M", border: 0 });
    expect(size).toBeLessThanOrEqual(41);
    expect(data.length).toBe(size);
  });

  test("JSON embutido e HTML não fecham a tag nem injetam marcação", () => {
    const json = jsonForScript({ x: "</script><!-- &  " });
    expect(json).not.toContain("<");
    expect(json).not.toContain(">");
    expect(json).not.toContain(" ");
    expect(JSON.parse(json)).toEqual({ x: "</script><!-- &  " });
    expect(escapeHtml(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  });
});

describe("página web da VPS", () => {
  let assets: WebAssets;
  beforeAll(async () => {
    assets = await buildWebAssets();
  }, 60_000);

  const app = () =>
    createApp({
      isReady: async () => true,
      auth: { client: {} as SqlClient, hasher: testHasher, webOrigin: ORIGIN },
      web: assets,
    });

  test("GET / serve o login no idioma pedido, com CSP fechada e sem cache", async () => {
    const pt = await app().request("/");
    expect(pt.status).toBe(200);
    expect(pt.headers.get("content-type")).toContain("text/html");
    expect(pt.headers.get("content-security-policy")).toBe(PAGE_CSP);
    expect(pt.headers.get("x-frame-options")).toBe("DENY");
    expect(pt.headers.get("referrer-policy")).toBe("same-origin");
    expect(pt.headers.get("cache-control")).toBe("no-store");
    const html = await pt.text();
    expect(html).toContain('<html lang="pt-BR"');
    expect(html).toContain("Parear aparelho");
    expect(html).toContain('autocomplete="current-password"');
    expect(html).toContain('<meta name="referrer" content="same-origin">');
    expect(html).not.toContain("no-referrer");

    const en = await app().request("/", { headers: { "accept-language": "en-US" } });
    expect(await en.text()).toContain("Pair device");
    expect(en.headers.get("content-language")).toBe("en");
  });

  test("sem script, estilo, fonte ou formulário de outra origem", async () => {
    const html = renderPage("pt-BR");
    expect(html).not.toMatch(/<script(?![^>]*(type="application\/json"|src="\/assets\/app\.js"))/);
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
    expect(html).not.toContain(" style=");
    expect(html).not.toContain("onclick");
    expect(PAGE_CSP).not.toContain("unsafe");
  });

  test("script e estilo da própria imagem, sem chamada a outro lugar", async () => {
    const js = await app().request("/assets/app.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    const script = await js.text();
    // A única URL absoluta é o namespace do SVG; nada de telemetria, CDN ou import dinâmico.
    const urls = script.match(/https?:\/\/[^\s"'`)]+/g) ?? [];
    expect(urls.every((url) => url === "http://www.w3.org/2000/svg")).toBe(true);
    expect(script).not.toMatch(/\bimport\(|\beval\(|new Function|localStorage|sendBeacon/);
    expect(script).toContain("/api/v1");

    const css = await app().request("/assets/app.css");
    expect(css.headers.get("content-type")).toContain("text/css");
    const style = await css.text();
    expect(style).toContain("--color-primary");
    expect(style).not.toMatch(/@import|url\(/);
  });

  test("sem login web configurado, a página não existe", async () => {
    const bare = createApp({ isReady: async () => true, web: assets });
    expect((await bare.request("/")).status).toBe(404);
  });
});
