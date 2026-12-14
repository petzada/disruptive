import { ConfigError, loadConfig } from "../config.ts";
import type { SqlClient } from "../db/client.ts";
import { migrate } from "../db/migrate.ts";
import { errorCode } from "../log.ts";
import { BootstrapError, bootstrapOwner, MULTIPLE_WORKSPACES } from "./bootstrap.ts";
import { newPasswordProblem, normalizeEmail, type PasswordHasher } from "./password.ts";
import {
  createSecretReader,
  PromptCancelled,
  type PromptInput,
  type PromptOutput,
  PromptUnsupported,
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
} as const;

export interface BootstrapCliDeps {
  env: Record<string, string | undefined>;
  stdin: PromptInput;
  /** Mensagens para quem roda o comando (stderr). Nunca recebe e-mail, senha ou URL. */
  stderr: PromptOutput;
  connect: (databaseUrl: string) => SqlClient;
  hasher: PasswordHasher;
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
    say(`Falha ao criar o dono (${errorCode(err)}). Nada foi alterado.`);
    return EXIT.failed;
  } finally {
    reader.close();
    await client.close().catch(() => {});
  }
}
