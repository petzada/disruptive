// Tool call escrita como texto nunca chega crua à DM (issue #347): o filtro tira só esses blocos, em streaming, e
// deixa o resto (outras tags, código cercado, comparações com `<`) como veio.
import { describe, expect, test } from "bun:test";

import { stripToolMarkup, ToolMarkupFilter } from "./markup.ts";

// As tags são montadas aqui, e não escritas por extenso, para o arquivo não parecer uma tool call de verdade.
const LT = "<";
const open = (name: string, attrs = "") => `${LT}${name}${attrs ? ` ${attrs}` : ""}>`;
const close = (name: string) => `${LT}/${name}>`;
const NS = `${"ant"}ml:`;

/** O mesmo texto partido em pedaços de `size` caracteres, como os deltas do modelo. */
function streamed(text: string, size: number): { text: string; removed: number } {
  const filter = new ToolMarkupFilter();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += filter.push(text.slice(i, i + size));
  out += filter.end();
  return { text: out, removed: filter.removed };
}

const BLOCK = [
  open("function_calls"),
  open("invoke", 'name="Write"'),
  `${open("parameter", 'name="path"')}/x${close("parameter")}`,
  close("invoke"),
  close("function_calls"),
].join("\n");
const ANSWER = `Vou salvar.\n${BLOCK}\nPronto.`;

describe("stripToolMarkup", () => {
  test("tira function_calls/invoke e mantém o texto em volta", () => {
    expect(stripToolMarkup(ANSWER)).toEqual({ text: "Vou salvar.\n\nPronto.", removed: 1 });
  });

  test("com prefixo de namespace e maiúsculas no fechamento", () => {
    const text = `a${open(`${NS}invoke`, 'name="Glob"')}x${close(`${NS}INVOKE`)}b`;
    expect(stripToolMarkup(text)).toEqual({ text: "ab", removed: 1 });
  });

  test("tool_use, tool_call e function_call também saem; tag que se fecha sozinha sai sozinha", () => {
    expect(stripToolMarkup(`1${open("tool_use")}{"name":"Bash"}${close("tool_use")}2`).text).toBe("12");
    expect(stripToolMarkup(`1${open("tool_call")}x${close("tool_call")}2`).text).toBe("12");
    expect(stripToolMarkup(`1${open("function_call")}x${close("function_call")}2`).text).toBe("12");
    expect(stripToolMarkup(`1${LT}invoke name="x"/>2`)).toEqual({ text: "12", removed: 1 });
  });

  test("fechamento solto sai; bloco que nunca fecha leva o resto da resposta", () => {
    expect(stripToolMarkup(`fim${close("function_calls")}`)).toEqual({ text: "fim", removed: 1 });
    expect(stripToolMarkup(`antes ${open("invoke", 'name="PowerShell"')} ls -la e mais nada`)).toEqual({
      text: "antes ",
      removed: 1,
    });
  });

  test("conservador: outras tags, comparações e texto parecido passam intactos", () => {
    const texts = [
      "3 < 5 e 7 > 2",
      `use ${open("div")} e ${open("p")} no HTML`,
      `${open("invoker")} não é tag de ferramenta`,
      `${open("tool_user")} também não`,
      "a<b",
      "fim com <",
      "fim com <p",
      "custo <= 10",
      "seta <- aqui",
    ];
    for (const text of texts) expect(stripToolMarkup(text)).toEqual({ text, removed: 0 });
  });

  test("dentro de bloco de código cercado nada é tocado", () => {
    const text = `Exemplo:\n\`\`\`xml\n${BLOCK}\n\`\`\`\nE fora: ${open("invoke", 'name="x"')}y${close("invoke")}!`;
    expect(stripToolMarkup(text)).toEqual({
      text: `Exemplo:\n\`\`\`xml\n${BLOCK}\n\`\`\`\nE fora: !`,
      removed: 1,
    });
  });
});

describe("ToolMarkupFilter em streaming", () => {
  test("o resultado não depende de como o texto foi partido", () => {
    const fenced = `ok\n\`\`\`\n${open("invoke")}\n\`\`\`\n`;
    const samples = [
      ANSWER,
      fenced,
      "3 < 5 e <p> fica",
      `x${open(`${NS}function_calls`)}y${close(`${NS}function_calls`)}z`,
    ];
    for (const text of samples) {
      const whole = stripToolMarkup(text);
      for (const size of [1, 2, 3, 5, 7, 13, 64]) expect(streamed(text, size)).toEqual(whole);
    }
  });

  test("segura só o que pode ser começo de tag e devolve no fim", () => {
    const filter = new ToolMarkupFilter();
    expect(filter.push("olá <")).toBe("olá ");
    expect(filter.push("inv")).toBe("");
    expect(filter.push("entário")).toBe("<inventário");
    expect(filter.push(" fim <p")).toBe(" fim ");
    expect(filter.end()).toBe("<p");
    expect(filter.removed).toBe(0);
  });

  test("tag nossa interrompida no fim da resposta não vaza", () => {
    const filter = new ToolMarkupFilter();
    expect(filter.push(`texto ${LT}invoke name="Wr`)).toBe("texto ");
    expect(filter.end()).toBe("");
    expect(filter.removed).toBe(1);
  });
});
