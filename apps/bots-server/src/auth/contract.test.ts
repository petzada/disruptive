import { describe, expect, test } from "bun:test";
import {
  OWNER_SESSION_COOKIE as CONTRACT_COOKIE,
  EMAIL_MAX_LENGTH as CONTRACT_EMAIL_MAX,
  PASSWORD_MAX_LENGTH as CONTRACT_PASSWORD_MAX,
  PASSWORD_MIN_LENGTH as CONTRACT_PASSWORD_MIN,
  decodeBotsErrorBody,
  decodeSessionCreated,
  decodeSessionCreateRequest,
} from "../../../../packages/contracts/src/bots/account.ts";
import { ERROR_STATUS, errorBody } from "../http.ts";
import { EMAIL_MAX_LENGTH, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./password.ts";
import { OWNER_SESSION_COOKIE } from "./session.ts";

// O servidor não importa o pacote de contratos (a imagem não leva o Effect); este teste garante que os dois
// lados falam a mesma coisa.
describe("contrato da conta", () => {
  test("constantes iguais às do contrato", () => {
    expect(OWNER_SESSION_COOKIE).toBe(CONTRACT_COOKIE);
    expect(EMAIL_MAX_LENGTH).toBe(CONTRACT_EMAIL_MAX);
    expect(PASSWORD_MIN_LENGTH).toBe(CONTRACT_PASSWORD_MIN);
    expect(PASSWORD_MAX_LENGTH).toBe(CONTRACT_PASSWORD_MAX);
  });

  test("corpos de erro e de sessão decodificam no schema do contrato", () => {
    const decodeError = decodeBotsErrorBody;
    for (const code of Object.keys(ERROR_STATUS) as Array<keyof typeof ERROR_STATUS>) {
      expect(() => decodeError(errorBody(code))).not.toThrow();
    }
    expect(() => decodeError(errorBody("rate_limited", 1000))).not.toThrow();
    expect(() => decodeError({ error: { code: "outro", requestId: "x" } })).toThrow();
    expect(() => decodeSessionCreated({ memberId: crypto.randomUUID() })).not.toThrow();
    expect(() => decodeSessionCreateRequest({ email: "a@b.c", password: "x" })).not.toThrow();
  });
});
