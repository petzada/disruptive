/**
 * Comando local que cria o dono: `bun bootstrap-owner.js` dentro da imagem (veja o README).
 * E-mail e senha vêm do stdin sem eco; a URL do banco, do ambiente, como no servidor.
 */
import { runBootstrapOwner } from "./auth/bootstrap-cli.ts";
import { createPasswordHasher } from "./auth/password.ts";
import { connectPostgres, createPostgresClient } from "./db/client.ts";

const code = await runBootstrapOwner({
  env: process.env,
  stdin: process.stdin,
  stderr: process.stderr,
  connect: (url) => createPostgresClient(connectPostgres(url)),
  hasher: createPasswordHasher(),
});
process.exit(code);
