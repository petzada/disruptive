import { createPasswordHasher } from "../auth/password.ts";

/** Argon2id com custo baixo, só para os testes. A produção usa `PRODUCTION_ARGON2`. */
export const testHasher = createPasswordHasher({ memoryCost: 1024, timeCost: 1 });
