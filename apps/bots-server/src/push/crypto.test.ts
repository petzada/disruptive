import { describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import {
  createVapidAuthorization,
  decodeBase64Url,
  decryptWebPushPayload,
  encodeBase64Url,
  encryptWebPushPayload,
  generateVapidKeyPair,
  loadVapidKeyPair,
  parseAuthSecret,
  parseP256dh,
  verifyVapidJwt,
} from "./crypto.ts";

describe("criptografia Web Push (RFC 8291 e RFC 8292)", () => {
  test("bate byte a byte com o vetor de teste do RFC 8291 seção 5", () => {
    const plaintext = Buffer.from("When I grow up, I want to be a watermelon", "utf8");
    const uaPrivate = decodeBase64Url("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94");
    const uaPublic = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const authSecret = "BTBZMqHH6r4Tts7J_aSIgg";
    const asPrivate = decodeBase64Url("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
    const salt = decodeBase64Url("DGv6ra1nlYgDCS1FRnbzlw");
    const expected =
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

    if (!uaPrivate || !asPrivate || !salt) throw new Error("vetor inválido");

    const encrypted = encryptWebPushPayload(plaintext, uaPublic, authSecret, {
      asPrivateKey: asPrivate,
      salt,
      recordSize: 4096,
    });
    expect(encodeBase64Url(encrypted)).toBe(expected);

    const decrypted = decryptWebPushPayload(encrypted, uaPrivate, authSecret);
    expect(decrypted.toString("utf8")).toBe("When I grow up, I want to be a watermelon");
  });

  test("cifra e decifra payload JSON aleatório com chaves geradas na hora", () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const uaPublic = encodeBase64Url(ua.getPublicKey());
    const authSecret = encodeBase64Url(randomBytes(16));
    const message = JSON.stringify({
      kind: "approval",
      conversationId: "11111111-1111-4111-8111-111111111111",
      eventId: "22222222-2222-4222-8222-222222222222",
    });

    const body = encryptWebPushPayload(Buffer.from(message, "utf8"), uaPublic, authSecret);
    const decrypted = decryptWebPushPayload(body, ua.getPrivateKey(), authSecret);
    expect(decrypted.toString("utf8")).toBe(message);
  });

  test("gera e verifica JWT VAPID ES256 carregado em hex ou base64url", () => {
    const { privateKeyBase64Url, keyPair } = generateVapidKeyPair();
    const privateHex = decodeBase64Url(privateKeyBase64Url)?.toString("hex") ?? "";
    const fromHex = loadVapidKeyPair(privateHex);
    expect(fromHex.publicKey).toBe(keyPair.publicKey);
    expect(parseP256dh(keyPair.publicKey)).not.toBeNull();

    const header = createVapidAuthorization({
      endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
      subject: "https://bots.tailnet.ts.net",
      keyPair: fromHex,
      nowSec: 1_700_000_000,
      ttlSec: 3600,
    });
    const match = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(header);
    expect(match).not.toBeNull();
    const jwt = match?.[1] ?? "";
    const pub = match?.[2] ?? "";
    expect(pub).toBe(keyPair.publicKey);

    const claims = verifyVapidJwt(jwt, pub);
    expect(claims).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_700_003_600,
      sub: "https://bots.tailnet.ts.net",
    });
  });

  test("recusa chaves p256dh e auth malformadas", () => {
    expect(parseP256dh("not-a-key")).toBeNull();
    expect(parseP256dh(encodeBase64Url(Buffer.alloc(65, 0x02)))).toBeNull();
    expect(parseAuthSecret("curto")).toBeNull();
    expect(parseAuthSecret(encodeBase64Url(Buffer.alloc(15, 1)))).toBeNull();
  });
});
