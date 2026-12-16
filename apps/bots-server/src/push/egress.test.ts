import { describe, expect, test } from "bun:test";
import { isBlockedPushAddress, validatePushEndpoint } from "./egress.ts";

describe("validação de saída para Web Push", () => {
  const publicDns = async () => [{ address: "142.250.79.42", family: 4 }];

  test("aceita endpoint HTTPS público", async () => {
    const res = await validatePushEndpoint("https://fcm.googleapis.com/fcm/send/token", {
      resolve: publicDns,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.address).toBe("142.250.79.42");
  });

  test("recusa HTTP, credenciais na URL e portas não 443", async () => {
    for (const bad of [
      "http://fcm.googleapis.com/fcm/send/token",
      "https://user:pass@fcm.googleapis.com/fcm/send/token",
      "https://fcm.googleapis.com:8443/fcm/send/token",
      "javascript:alert(1)",
    ]) {
      const res = await validatePushEndpoint(bad, { resolve: publicDns });
      expect(res.ok, bad).toBe(false);
    }
  });

  test("recusa IPs privados, loopback, link-local, tailnet/CGNAT, IPv6 interno e hosts internos", async () => {
    const blockedUrls = [
      "https://127.0.0.1/push",
      "https://10.0.0.5/push",
      "https://172.16.0.10/push",
      "https://192.168.1.1/push",
      "https://100.64.0.1/push",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/push",
      "https://[fd7a:115c:a1e0::1]/push",
      "https://[fe80::1]/push",
      "https://[::ffff:127.0.0.1]/push",
      "https://localhost/push",
      "https://sub.localhost/push",
      "https://printer.local/push",
      "https://service.internal/push",
      "https://postgres/push",
      "https://bots-server/push",
    ];
    for (const url of blockedUrls) {
      const res = await validatePushEndpoint(url, { resolve: publicDns });
      expect(res.ok, url).toBe(false);
    }
  });

  test("recusa DNS que devolve endereço privado ou mistura público com privado", async () => {
    const mixed = await validatePushEndpoint("https://push.vendor.org/sub/1", {
      resolve: async () => [
        { address: "142.250.79.42", family: 4 },
        { address: "10.0.0.1", family: 4 },
      ],
    });
    expect(mixed).toEqual({ ok: false, reason: "blocked" });

    const loopback = await validatePushEndpoint("https://push.vendor.org/sub/2", {
      resolve: async () => [{ address: "::1", family: 6 }],
    });
    expect(loopback).toEqual({ ok: false, reason: "blocked" });

    expect(isBlockedPushAddress("142.250.79.42")).toBe(false);
    expect(isBlockedPushAddress("2606:4700:4700::1111")).toBe(false);
    expect(isBlockedPushAddress("100.100.100.100")).toBe(true);
  });
});
