import { ConfigError, loadConfig } from "../config.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { errorCode } from "../log.ts";
import { BootstrapError, bootstrapOwner, MULTIPLE_WORKSPACES, resetOwnerPassword } from "./bootstrap.ts";
import { newPasswordProblem, normalizeEmail, type PasswordHasher } from "./password.ts";
import {
  createSecretReader,
  PromptCancelled,
  type PromptInput,
  type PromptOutput,
  PromptUnsupported,
  type SecretReader,
} from "./prompt.ts";

/** Códigos de saída do comando `bootstrap-owner`. */
export const EXIT = {
  /** Dono criado agora. */
  created: 0,
  /** Falha de banco ou de configuração. Nada foi alterado. */
  failed: 1,
  /** Entrada inválida ou cancelada. Nada foi alterado. */
  invalid: 2,
  /** Já existe um dono. Nada foi alterado. O instalador trata como sucesso. */
  exists: 3,
  /** `--reset` sem dono criado. Nada foi alterado. */
  noOwner: 4,
} as const;

/** Com `--reset` (#351), o código 0 quer dizer "senha trocada". */
export const RESET_FLAG = "--reset";

export interface BootstrapCliDeps {
  env: Record<string, string | undefined>;
  stdin: PromptInput;
  /** Mensagens para quem roda o comando (stderr). Nunca recebe e-mail, senha ou URL. */
  stderr: PromptOutput;
  connect: (databaseUrl: string) => SqlClient;
  hasher: PasswordHasher;
  /** Argumentos do comando: nenhum (criar o dono) ou só `--reset` (redefinir a senha). */
  args?: readonly string[];
}

async function databaseState(client: SqlClient): Promise<{ workspaces: number; owners: number }> {
  const [row] = await client.query<{ workspaces: number; owners: number }>(
    `SELECT (SELECT count(*)::int FROM workspace) AS workspaces,
            (SELECT count(*)::int FROM member WHERE role = 'owner') AS owners`,
  );
  return { workspaces: row?.workspaces ?? 0, owners: row?.owners ?? 0 };
}

/**
 * Cria o dono a partir de e-mail e senha lidos sem eco do stdin, nunca de argumento ou ambiente. Num terminal,
 * pede cada valor duas vezes. Num pipe, lê duas linhas: e-mail e senha. Aplica as migrações pendentes antes.
 */
export async function runBootstrapOwner(deps: BootstrapCliDeps): Promise<number> {
  const say = (text: string) => deps.stderr.write(`${text.charAt(0).toUpperCase()}${text.slice(1)}\n`);
  const args = deps.args ?? [];
  if (args.length > 1 || (args.length === 1 && args[0] !== RESET_FLAG)) {
    // Nunca ecoa o argumento: alguém pode ter passado a senha por engano.
    say(`Uso: bun bootstrap-owner.js [${RESET_FLAG}]. A senha nunca vai na linha de comando. Nada foi alterado.`);
    return EXIT.invalid;
  }
  const reset = args[0] === RESET_FLAG;
  let databaseUrl: string;
  try {
    databaseUrl = loadConfig(deps.env).databaseUrl;
  } catch (err) {
    say(err instanceof ConfigError ? err.message : "configuração inválida");
    return EXIT.failed;
  }

  let client: SqlClient;
  try {
    client = deps.connect(databaseUrl);
  } catch (err) {
    say(`DATABASE_URL inválida (${errorCode(err)})`);
    return EXIT.failed;
  }
  const reader = createSecretReader(deps.stdin, deps.stderr);
  try {
    await migrate(client);
    // Antes de ler qualquer entrada: banco com vários workspaces é recusado, mesmo com dono; com dono, nada muda.
    const state = await databaseState(client);
    if (state.workspaces > 1) {
      say(`${MULTIPLE_WORKSPACES}. Nada foi alterado.`);
      return EXIT.failed;
    }
    if (reset) return await runReset(client, reader, deps.hasher, state.owners, say);
    if (state.owners > 0) {
      say("Já existe um dono. Nada foi alterado.");
      return EXIT.exists;
    }

    const email = normalizeEmail(await reader.read("E-mail do dono: "));
    if (email === null) {
      say("E-mail inválido. Nada foi alterado.");
      return EXIT.invalid;
    }
    if (reader.interactive && normalizeEmail(await reader.read("Repita o e-mail: ")) !== email) {
      say("Os e-mails não conferem. Nada foi alterado.");
      return EXIT.invalid;
    }
    const password = await reader.read("Senha: ");
    const problem = newPasswordProblem(password);
    if (problem !== null) {
      say(`${problem}. Nada foi alterado.`);
      return EXIT.invalid;
    }
    if (reader.interactive && (await reader.read("Repita a senha: ")) !== password) {
      say("As senhas não conferem. Nada foi alterado.");
      return EXIT.invalid;
    }

    const result = await bootstrapOwner(client, { email, password }, deps.hasher);
    if (result.status === "exists") {
      say("Já existe um dono. Nada foi alterado.");
      return EXIT.exists;
    }
    say("Dono e projeto Pessoal criados. Entre pela web do servidor.");
    return EXIT.created;
  } catch (err) {
    if (err instanceof PromptUnsupported) {
      say(
        "Este terminal não permite desligar o eco. Use um terminal com TTY ou passe os valores por pipe. Nada foi alterado.",
      );
      return EXIT.invalid;
    }
    if (err instanceof PromptCancelled) {
      say("Cancelado. Nada foi alterado.");
      return EXIT.invalid;
    }
    if (err instanceof BootstrapError) {
      say(`${err.message}. Nada foi alterado.`);
      return EXIT.failed;
    }
    // Nunca a mensagem do driver: pode trazer a URL com a senha do banco.
    say(`Falha ao ${reset ? "redefinir a senha" : "criar o dono"} (${errorCode(err)}). Nada foi alterado.`);
    return EXIT.failed;
  } finally {
    reader.close();
    await client.close().catch(() => {});
  }
}

/**
 * `--reset` (#351): pede a nova senha sem eco (duas vezes num terminal, uma linha num pipe), troca o hash, encerra
 * as sessões web do dono e grava a auditoria. Sem dono, sai com 4 antes de ler qualquer coisa.
 */
async function runReset(
  client: SqlClient,
  reader: SecretReader,
  hasher: PasswordHasher,
  owners: number,
  say: (text: string) => void,
): Promise<number> {
  if (owners === 0) {
    say("Ainda não há dono. Rode sem --reset para criar. Nada foi alterado.");
    return EXIT.noOwner;
  }
  const password = await reader.read("Nova senha do dono: ");
  const problem = newPasswordProblem(password);
  if (problem !== null) {
    say(`${problem}. Nada foi alterado.`);
    return EXIT.invalid;
  }
  if (reader.interactive && (await reader.read("Repita a nova senha: ")) !== password) {
    say("As senhas não conferem. Nada foi alterado.");
    return EXIT.invalid;
  }
  const result = await resetOwnerPassword(client, { password }, hasher);
  if (result.status === "missing") {
    say("Ainda não há dono. Rode sem --reset para criar. Nada foi alterado.");
    return EXIT.noOwner;
  }
  say(
    `Senha do dono trocada e sessões web encerradas (${result.sessionsRevoked}). Os aparelhos pareados continuam. Entre de novo pela web do servidor.`,
  );
  return EXIT.created;
}
