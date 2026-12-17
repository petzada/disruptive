import { describe, expect, test } from "bun:test";
import { findMentions, MAX_CALLED, routeChannelMessage, rulesRouter } from "./mentions.ts";

const id = (): string => crypto.randomUUID();
const ids = [id(), id(), id(), id(), id()] as const;
const candidates = [
  { botId: ids[0], name: "Tess", description: "Revisora" },
  { botId: ids[1], name: "Dev", description: "Programador" },
  { botId: ids[2], name: "Dev Bot", description: "Outro programador" },
  { botId: ids[3], name: "Ana", description: "Pesquisa" },
  { botId: ids[4], name: "Bia", description: "Testes" },
];

describe("menções e regras do canal (#301)", () => {
  test("resolve @nome contra os membros, na ordem, sem repetir e preferindo o nome mais longo", () => {
    expect(findMentions("@Tess revisa isso", candidates)).toEqual([ids[0]]);
    expect(findMentions("@dev bot e @TESS, e de novo @Tess", candidates)).toEqual([ids[2], ids[0]]);
    expect(findMentions("@Dev, olha", candidates)).toEqual([ids[1]]);
    // Fim de nome exige fronteira: @Tessa não é @Tess; e-mail e código não contam.
    expect(findMentions("@Tessa e tess@exemplo.test", candidates)).toEqual([]);
    expect(findMentions("veja `@Tess` e ```\n@Ana\n```", candidates)).toEqual([]);
    // Quem não é membro não é resolvido.
    expect(findMentions("@Zeca", candidates)).toEqual([]);
  });

  test("no máximo 4 bots por mensagem", () => {
    const all = findMentions("@Tess @Dev @Dev Bot @Ana @Bia", candidates);
    expect(all).toHaveLength(MAX_CALLED);
    expect(all).toEqual([ids[0], ids[1], ids[2], ids[3]]);
  });

  test("regras: só o vocativo no começo chama; o resto não chama ninguém", async () => {
    expect(await rulesRouter({ text: "Tess, revisa isso", candidates })).toEqual({
      strategy: "rules",
      botIds: [ids[0]],
    });
    expect(await rulesRouter({ text: "  dev bot: roda os testes", candidates })).toEqual({
      strategy: "rules",
      botIds: [ids[2]],
    });
    expect(await rulesRouter({ text: "alguém revisa isso?", candidates })).toEqual({ strategy: "rules", botIds: [] });
    expect(await rulesRouter({ text: "Tess revisa isso", candidates })).toEqual({ strategy: "rules", botIds: [] });
  });

  test("menção explícita pula o roteador; mensagem de bot sem menção não chama ninguém", async () => {
    let called = 0;
    const router = async () => {
      called += 1;
      return { strategy: "rules" as const, botIds: [ids[3]] };
    };
    expect(await routeChannelMessage({ text: "@Bia testa", author: "owner", candidates, router })).toEqual({
      strategy: "mention",
      botIds: [ids[4]],
    });
    expect(called).toBe(0);
    expect(await routeChannelMessage({ text: "testa tudo", author: "bot", candidates, router })).toBeUndefined();
    expect(called).toBe(0);
    expect(await routeChannelMessage({ text: "testa tudo", author: "owner", candidates, router })).toEqual({
      strategy: "rules",
      botIds: [ids[3]],
    });
  });

  test("a saída do roteador é filtrada para membros, sem repetir e até 4; falha não chama ninguém", async () => {
    const outsider = crypto.randomUUID();
    const router = async () => ({
      strategy: "jev" as const,
      botIds: [outsider, ids[0], ids[0], ids[1], ids[2], ids[3]],
    });
    expect(await routeChannelMessage({ text: "oi", author: "owner", candidates, router })).toEqual({
      strategy: "jev",
      botIds: [ids[0], ids[1], ids[2], ids[3]],
    });
    const broken = async () => {
      throw new Error("fora do ar");
    };
    expect(await routeChannelMessage({ text: "oi", author: "owner", candidates, router: broken })).toEqual({
      strategy: "rules",
      botIds: [],
      errorCode: "router_failed",
    });
  });
});
