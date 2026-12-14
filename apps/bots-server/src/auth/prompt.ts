/** O mínimo de um stdin que o leitor usa (process.stdin ou um dublê nos testes). */
export interface PromptInput {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  off(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
  off(event: "end", listener: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface PromptOutput {
  write(text: string): unknown;
}

export class PromptCancelled extends Error {
  override name = "PromptCancelled";
}

/** Terminal que não deixa desligar o eco: o leitor recusa em vez de mostrar o que for digitado. */
export class PromptUnsupported extends Error {
  override name = "PromptUnsupported";
}

export interface SecretReader {
  /** Lê uma linha sem eco. Num terminal, desliga o eco (modo raw); num pipe, lê a próxima linha. */
  read(prompt: string): Promise<string>;
  /** Verdadeiro quando a entrada é um terminal (o chamador pede confirmação só nesse caso). */
  readonly interactive: boolean;
  close(): void;
}

const MAX_LINE = 4096;

/**
 * Leitor de linhas privadas para o bootstrap. Nunca escreve o que foi digitado: num terminal, o modo raw
 * desliga o eco do próprio terminal, e o leitor trata Enter, Backspace, Ctrl+C e Ctrl+D. Num pipe, cada
 * linha é um valor (aceita `\r\n`). Os avisos vão para `output` (stderr), nunca o valor.
 */
export function createSecretReader(input: PromptInput, output: PromptOutput): SecretReader {
  // Um TTY sem setRawMode ecoaria a senha: nunca cai no modo pipe, recusa na leitura.
  const interactive = input.isTTY === true;
  const canHideEcho = typeof input.setRawMode === "function";
  const decoder = new TextDecoder();
  let buffer = "";
  let ended = false;
  let failure: Error | null = null;
  let lastWasCr = false;
  let wake: (() => void) | null = null;

  const onData = (chunk: string | Uint8Array) => {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    for (const ch of text) {
      if (interactive) {
        if (ch === "\u0003") {
          failure = new PromptCancelled("cancelado");
          break;
        }
        if (ch === "\u0004") {
          if (buffer.length === 0) ended = true;
          continue;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (buffer.length > 0 && !buffer.endsWith("\n")) buffer = Array.from(buffer).slice(0, -1).join("");
          continue;
        }
        if (ch === "\n" && lastWasCr) {
          lastWasCr = false;
          continue;
        }
        lastWasCr = ch === "\r";
        buffer += ch === "\r" ? "\n" : ch;
      } else {
        buffer += ch;
      }
      if (buffer.length > MAX_LINE * 4) {
        failure = new PromptCancelled("entrada longa demais");
        break;
      }
    }
    wake?.();
  };
  const onEnd = () => {
    ended = true;
    wake?.();
  };
  input.on("data", onData);
  input.on("end", onEnd);

  return {
    interactive,
    async read(prompt) {
      if (interactive && !canHideEcho) throw new PromptUnsupported("terminal sem modo raw");
      output.write(prompt);
      if (interactive) input.setRawMode?.(true);
      input.resume();
      try {
        for (;;) {
          if (failure !== null) throw failure;
          const newline = buffer.indexOf("\n");
          if (newline >= 0) {
            let line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (line.endsWith("\r")) line = line.slice(0, -1);
            if (line.length > MAX_LINE) throw new PromptCancelled("entrada longa demais");
            return line;
          }
          if (ended) {
            if (buffer.length > 0 && !interactive) {
              const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
              buffer = "";
              return line;
            }
            throw new PromptCancelled("entrada encerrada");
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = null;
        }
      } finally {
        if (interactive) {
          input.setRawMode?.(false);
          output.write("\n");
        }
        input.pause();
      }
    },
    close() {
      input.off("data", onData);
      input.off("end", onEnd);
      buffer = "";
    },
  };
}
