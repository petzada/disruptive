// Mesmos limites de `packages/contracts/src/bots/account.ts`; um teste confere. O servidor não importa o
// pacote de contratos para a imagem não levar o Effect.
export const EMAIL_MAX_LENGTH = 254;
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

/** Custo do Argon2id. `memoryCost` em KiB. Os testes usam um custo menor para não demorar. */
export interface Argon2Params {
  memoryCost: number;
  timeCost: number;
}

/** Produção: 64 MiB e 3 passagens (acima do mínimo da OWASP para Argon2id). */
export const PRODUCTION_ARGON2: Argon2Params = { memoryCost: 65_536, timeCost: 3 };

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
}

export function createPasswordHasher(params: Argon2Params = PRODUCTION_ARGON2): PasswordHasher {
  return {
    hash: (password) => Bun.password.hash(password, { algorithm: "argon2id", ...params }),
    // Um hash malformado no banco nunca autentica nem vaza o erro.
    verify: (password, hash) => Bun.password.verify(password, hash, "argon2id").catch(() => false),
  };
}

// Forma simples e conservadora: uma @, sem espaços nem caracteres de controle, domínio com ponto.
const EMAIL_PATTERN = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u;

/** Normaliza o e-mail (trim e minúsculas) ou retorna `null` se a forma for inválida. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email)) return null;
  return email;
}

/** Senha aceita no login: string dentro dos limites. Não é aparada, para não mudar o que o dono digitou. */
export function isAcceptablePassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= PASSWORD_MAX_LENGTH;
}

/** Senha aceita na criação do dono: além dos limites, um mínimo de tamanho. Retorna o motivo da recusa. */
export function newPasswordProblem(value: string): string | null {
  if (value.length < PASSWORD_MIN_LENGTH) return `a senha precisa de pelo menos ${PASSWORD_MIN_LENGTH} caracteres`;
  if (value.length > PASSWORD_MAX_LENGTH) return `a senha pode ter no máximo ${PASSWORD_MAX_LENGTH} caracteres`;
  if (value.trim() !== value) return "a senha não pode começar nem terminar com espaço";
  return null;
}
