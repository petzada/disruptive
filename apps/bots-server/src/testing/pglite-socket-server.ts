/**
 * Postgres 17 real (PGlite) servido por socket num processo próprio, para testar o driver de produção
 * (postgres.js). Fica fora do processo do `bun test` porque os testes de UI registram o happy-dom, que troca o
 * `CustomEvent` global, e o servidor de socket do PGlite deixa de conseguir emitir eventos no mesmo processo.
 *
 * Uso: `bun pglite-socket-server.ts <porta>`. Escreve `ready` no stdout quando aceita conexões e encerra quando o
 * stdin fecha (o processo pai terminou ou desistiu).
 */
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("porta inválida");
  process.exit(2);
}

const pg = await PGlite.create({ extensions: { vector } });
const server = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port });
await server.start();
process.stdout.write("ready\n");

let stopping = false;
async function stop(): Promise<never> {
  if (!stopping) {
    stopping = true;
    await server.stop().catch(() => {});
    await pg.close().catch(() => {});
  }
  process.exit(0);
}
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
// Sem o pai, o processo não fica órfão segurando a porta.
process.stdin.on("end", () => void stop());
process.stdin.on("close", () => void stop());
process.stdin.resume();
