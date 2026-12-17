import { describe, expect, test } from "bun:test";
import { isAllowedOrigin, originAcceptable, pairingClaimOriginAcceptable, parseWebOrigin } from "./origin.ts";

describe("origem da web do dono", () => {
  test("aceita só https://host[:porta] sem caminho", () => {
    expect(parseWebOrigin("https://bots.exemplo.test")).toBe("https://bots.exemplo.test");
    expect(parseWebOrigin("https://bots.exemplo.test/")).toBe("https://bots.exemplo.test");
    expect(parseWebOrigin("https://bots.exemplo.test:8443")).toBe("https://bots.exemplo.test:8443");
    for (const bad of [
      "http://bots.exemplo.test",
      "https://bots.exemplo.test/web",
      "https://bots.exemplo.test?x=1",
      "https://user:senha@bots.exemplo.test",
      "https://BOTS.exemplo.test",
      "https://bots.exemplo.test:443",
      "bots.exemplo.test",
      "*",
    ]) {
      expect(parseWebOrigin(bad)).toBeNull();
    }
  });

  test("compara Origin com a configuração e exige same-origin quando informado", () => {
    const allowed = "https://bots.exemplo.test";
    const h = (init: Record<string, string>) => new Headers(init);
    expect(isAllowedOrigin(h({ origin: allowed }), allowed)).toBe(true);
    expect(isAllowedOrigin(h({ origin: allowed, "sec-fetch-site": "same-origin" }), allowed)).toBe(true);
    expect(isAllowedOrigin(h({ origin: allowed, "sec-fetch-site": "same-site" }), allowed)).toBe(false);
    expect(isAllowedOrigin(h({ host: "bots.exemplo.test" }), allowed)).toBe(false);
    expect(isAllowedOrigin(h({ origin: allowed }), undefined)).toBe(false);
  });

  test("Origin: null (Safari com no-referrer, #349) só passa na troca do código de pareamento", () => {
    const allowed = "https://bots.exemplo.test";
    const h = (init: Record<string, string>) => new Headers(init);
    // Regra geral, de sessão e de token: `null` nunca é a origem configurada.
    expect(isAllowedOrigin(h({ origin: "null" }), allowed)).toBe(false);
    expect(originAcceptable(h({ origin: "null" }), allowed)).toBe(false);
    expect(originAcceptable(h({ origin: "null", "sec-fetch-site": "same-origin" }), allowed)).toBe(false);
    // Troca do código: `null` da própria origem ou de navegador sem Sec-Fetch-*; o resto segue a regra geral.
    expect(pairingClaimOriginAcceptable(h({ origin: "null" }), allowed)).toBe(true);
    expect(pairingClaimOriginAcceptable(h({ origin: "null", "sec-fetch-site": "same-origin" }), allowed)).toBe(true);
    expect(pairingClaimOriginAcceptable(h({ origin: "null", "sec-fetch-site": "cross-site" }), allowed)).toBe(false);
    expect(pairingClaimOriginAcceptable(h({ origin: "null", "sec-fetch-site": "same-site" }), allowed)).toBe(false);
    expect(pairingClaimOriginAcceptable(h({ origin: "null" }), undefined)).toBe(false);
    expect(pairingClaimOriginAcceptable(h({ origin: allowed }), allowed)).toBe(true);
    expect(pairingClaimOriginAcceptable(h({}), allowed)).toBe(true);
    expect(pairingClaimOriginAcceptable(h({ origin: "https://mal.exemplo.test" }), allowed)).toBe(false);
    expect(pairingClaimOriginAcceptable(h({ origin: "NULL" }), allowed)).toBe(false);
  });
});
