/**
 * Login do Claude Code do bot pelo app (#350; ADR 0004: "logado no container por código de dispositivo").
 *
 * - `start` roda `claude auth login --claudeai` no container (argv, sem shell, no ambiente filtrado de `claudeEnv`,
 *   com o `CLAUDE_CONFIG_DIR` do volume do bot) e espera a URL de autorização. Ela só passa se for `https://` de um
 *   host da Anthropic. A CLI fica esperando o código no stdin, sem TTY.
 * - `submit` escreve o código colado pelo dono no stdin, numa linha só, e espera a CLI sair. Saída 0 e
 *   `.credentials.json` gravado no volume: o bot entrou. Qualquer outra coisa: `failed`, e o dono começa de novo.
 * - Um `start` novo encerra o anterior. Sem código em `idleMs`, o processo é encerrado.
 * - Nada do que a CLI imprime vai para log, e o código nunca é guardado nem registrado. Os tokens ficam só no
 *   `.credentials.json` que a própria CLI grava no volume do bot.
 */
import { existsSync, mkdirSync } from "node:fs";

import {
  type ClaudeLoginResult,
  type ConnectionState,
  claudeLoginResult,
  isClaudeAuthUrl,
} from "@disruptive/contracts/machine";

import { type Logger, silentLogger } from "../log.ts";
import { type ClaudePaths, claudeEnv, credentialsFile } from "./launch.ts";
import { bunSpawnCli, type CliProcess, type SpawnCli } from "./process.ts";

export const LOGIN_ARGS = ["auth", "login", "--claudeai"] as const;
// O app nativo desiste de um pedido em 15 s: os prazos daqui e do servidor cabem nisso.
export const LOGIN_URL_TIMEOUT_MS = 11_000;
export const LOGIN_CODE_TIMEOUT_MS = 11_000;
export const LOGIN_IDLE_MS = 10 * 60_000;

const CODE = /^[\x21-\x7e]{8,2048}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: sequências ANSI da CLI.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
const URL_IN_LINE = /https:\/\/[^\s"'<>`]+/g;

/** A primeira URL de autorização válida de uma linha da CLI. */
export function findAuthUrl(line: string): string | undefined {
  for (const match of line.replace(ANSI, "").matchAll(URL_IN_LINE)) {
    const candidate = match[0].replace(/[.,;:)\]]+$/, "");
    if (isClaudeAuthUrl(candidate)) return candidate;
  }
  return undefined;
}

export interface ClaudeLoginOptions {
  readonly paths: ClaudePaths;
  readonly spawn?: SpawnCli;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly command?: string;
  /** Confere o login depois da saída 0. Padrão: o `.credentials.json` no volume do bot. */
  readonly check?: () => Promise<ConnectionState>;
  readonly log?: Logger;
  readonly urlTimeoutMs?: number;
  readonly codeTimeoutMs?: number;
  readonly idleMs?: number;
}

interface Attempt {
  cli: CliProcess | undefined;
  exited: boolean;
  url: string | undefined;
  submitting: boolean;
  idle: ReturnType<typeof setTimeout> | undefined;
  readonly onUrl: Set<(url: string | undefined) => void>;
  readonly onExit: Set<(code: number | null) => void>;
}

export class ClaudeLoginFlow {
  private attempt: Attempt | undefined;
  private readonly log: Logger;

  constructor(private readonly opts: ClaudeLoginOptions) {
    this.log = opts.log ?? silentLogger;
  }

  /** Há um login esperando o código. */
  get waiting(): boolean {
    return this.attempt !== undefined && !this.attempt.exited;
  }

  async start(): Promise<ClaudeLoginResult> {
    this.cancel();
    const spawn = this.opts.spawn ?? bunSpawnCli;
    const attempt: Attempt = {
      cli: undefined,
      exited: false,
      url: undefined,
      submitting: false,
      idle: undefined,
      onUrl: new Set(),
      onExit: new Set(),
    };
    try {
      mkdirSync(this.opts.paths.configDir, { recursive: true, mode: 0o700 });
      attempt.cli = spawn({
        command: this.opts.command ?? "claude",
        args: [...LOGIN_ARGS],
        cwd: this.opts.paths.home,
        env: claudeEnv(this.opts.paths, this.opts.env ?? process.env),
        onLine: (line) => {
          if (attempt.url !== undefined || attempt.exited) return;
          const url = findAuthUrl(line);
          if (url === undefined) return;
          attempt.url = url;
          for (const fn of [...attempt.onUrl]) fn(url);
        },
        onExit: (code) => {
          if (attempt.exited) return;
          attempt.exited = true;
          if (attempt.idle !== undefined) clearTimeout(attempt.idle);
          if (this.attempt === attempt && !attempt.submitting) this.attempt = undefined;
          for (const fn of [...attempt.onUrl]) fn(undefined);
          for (const fn of [...attempt.onExit]) fn(code);
        },
      });
    } catch {
      this.log("warn", "claude login could not start");
      return { state: "unavailable" };
    }
    this.attempt = attempt;
    this.log("info", "claude login started");
    const url =
      attempt.url ??
      (attempt.exited ? undefined : await waitFor(attempt.onUrl, this.opts.urlTimeoutMs ?? LOGIN_URL_TIMEOUT_MS));
    if (url === TIMEOUT) {
      this.drop(attempt);
      return { state: "unavailable" };
    }
    if (url === undefined || attempt.exited || this.attempt !== attempt) {
      this.drop(attempt);
      return { state: "failed" };
    }
    attempt.idle = setTimeout(() => {
      this.log("info", "claude login expired");
      this.drop(attempt);
    }, this.opts.idleMs ?? LOGIN_IDLE_MS);
    return claudeLoginResult("awaiting_code", url);
  }

  async submit(code: string): Promise<ClaudeLoginResult> {
    const attempt = this.attempt;
    if (!CODE.test(code) || attempt?.cli === undefined || attempt.exited || attempt.submitting)
      return { state: "failed" };
    attempt.submitting = true;
    if (attempt.idle !== undefined) clearTimeout(attempt.idle);
    const exited = waitFor(attempt.onExit, this.opts.codeTimeoutMs ?? LOGIN_CODE_TIMEOUT_MS);
    if (!attempt.cli.write(`${code}\n`)) {
      this.drop(attempt);
      return { state: "failed" };
    }
    const exitCode = await exited;
    if (this.attempt === attempt) this.attempt = undefined;
    if (exitCode === TIMEOUT) {
      attempt.cli.kill();
      this.log("warn", "claude login did not finish");
      return { state: "failed" };
    }
    if (exitCode !== 0) {
      this.log("warn", "claude login refused");
      return { state: "failed" };
    }
    // O mesmo sinal que o driver usa antes de cada turno: o arquivo de login que a CLI grava no volume do bot.
    const check =
      this.opts.check ??
      (async (): Promise<ConnectionState> => (existsSync(credentialsFile(this.opts.paths)) ? "ok" : "absent"));
    const state = await check().catch(() => "unavailable" as const);
    this.log("info", "claude login finished", { ok: state === "ok" });
    return { state: state === "ok" ? "ok" : "failed" };
  }

  /** Encerra o login em andamento, se houver. */
  cancel(): void {
    if (this.attempt) this.drop(this.attempt);
  }

  private drop(attempt: Attempt): void {
    if (attempt.idle !== undefined) clearTimeout(attempt.idle);
    if (this.attempt === attempt) this.attempt = undefined;
    if (!attempt.exited) attempt.cli?.kill();
  }
}

const TIMEOUT = Symbol("timeout");

function waitFor<T>(listeners: Set<(value: T) => void>, timeoutMs: number): Promise<T | typeof TIMEOUT> {
  return new Promise((resolve) => {
    const listener = (value: T) => {
      clearTimeout(timer);
      listeners.delete(listener);
      resolve(value);
    };
    const timer = setTimeout(() => {
      listeners.delete(listener);
      resolve(TIMEOUT);
    }, timeoutMs);
    listeners.add(listener);
  });
}
