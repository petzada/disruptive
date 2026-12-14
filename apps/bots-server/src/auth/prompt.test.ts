import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createSecretReader, PromptCancelled, PromptUnsupported } from "./prompt.ts";

class FakeStdin extends EventEmitter {
  rawModes: boolean[] = [];
  constructor(readonly isTTY: boolean) {
    super();
  }
  setRawMode(mode: boolean) {
    this.rawModes.push(mode);
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
  type(text: string) {
    this.emit("data", Buffer.from(text, "utf8"));
  }
}

function output() {
  const written: string[] = [];
  return { written, write: (text: string) => written.push(text) };
}

describe("entrada privada do bootstrap", () => {
  test("no terminal, desliga o eco e nunca escreve o que foi digitado", async () => {
    const stdin = new FakeStdin(true);
    const out = output();
    const reader = createSecretReader(stdin, out);
    expect(reader.interactive).toBe(true);
    const pending = reader.read("Senha: ");
    stdin.type("segredo-");
    stdin.type("sintetico\u007f\u007fco\r");
    expect(await pending).toBe("segredo-sintetico");
    expect(stdin.rawModes).toEqual([true, false]);
    expect(out.written.join("")).toBe("Senha: \n");
    reader.close();
  });

  test("Ctrl+C cancela e devolve o terminal ao normal", async () => {
    const stdin = new FakeStdin(true);
    const reader = createSecretReader(stdin, output());
    const pending = reader.read("Senha: ");
    stdin.type("abc\u0003");
    await expect(pending).rejects.toBeInstanceOf(PromptCancelled);
    expect(stdin.rawModes).toEqual([true, false]);
  });

  test("Ctrl+D numa linha vazia encerra", async () => {
    const stdin = new FakeStdin(true);
    const reader = createSecretReader(stdin, output());
    const pending = reader.read("E-mail: ");
    stdin.type("\u0004");
    await expect(pending).rejects.toBeInstanceOf(PromptCancelled);
  });

  test("TTY sem setRawMode recusa antes de pedir qualquer valor", async () => {
    const stdin = new FakeStdin(true);
    Object.defineProperty(stdin, "setRawMode", { value: undefined });
    const out = output();
    const reader = createSecretReader(stdin, out);
    await expect(reader.read("Senha: ")).rejects.toBeInstanceOf(PromptUnsupported);
    expect(out.written).toEqual([]);
  });

  test("num pipe, lê uma linha por valor, aceitando \\r\\n e a última sem quebra", async () => {
    const stdin = new FakeStdin(false);
    const out = output();
    const reader = createSecretReader(stdin, out);
    expect(reader.interactive).toBe(false);
    stdin.type("dono@exemplo.test\r\nsenha-sint");
    stdin.type("etica-1");
    stdin.emit("end");
    expect(await reader.read("E-mail: ")).toBe("dono@exemplo.test");
    expect(await reader.read("Senha: ")).toBe("senha-sintetica-1");
    await expect(reader.read("Mais: ")).rejects.toBeInstanceOf(PromptCancelled);
    expect(out.written.join("")).not.toContain("senha-sintetica-1");
    expect(out.written.join("")).not.toContain("dono@exemplo.test");
  });
});
