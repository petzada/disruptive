/**
 * Humanização do texto que os bots mandam pelo WhatsApp (spec M4-03 §Regras 8; #291).
 *
 * Portado de `D/packages/engine/src/whatsapp/humanize.ts` (DougBot v0.8.38, AGPL-3.0) sem mudança de regra: tira da
 * resposta do modelo as frases feitas que denunciam um robô (a saudação antes da resposta, a oferta de ajuda no fim, os
 * volteios no meio). Por regra e com cuidado: uma frase que carrega um fato (número, endereço, dinheiro, dia) mantém as
 * palavras, e uma mensagem que é só frase feita sai como veio. O atraso de 2 a 8 s com "digitando" e o espaçamento na
 * conta ficam na fila (`outbox.ts`).
 */

const FACT =
  /\d|https?:|www\.|@|[$€£]|\b(?:segunda|ter[cç]a|quarta|quinta|sexta|s[aá]bado|domingo|feriado|amanh[ãa]|hoje|(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow)/iu;

/** Cheers that open an answer, each a sentence of its own ("Claro!", never "Claro que sim"). */
const OPENER =
  /^\s*(?:(?:com certeza|com (?:todo o )?prazer|claro(?: que sim)?|certamente|perfeito|certainly|of course|sure(?: thing)?|absolutely|definitely|my pleasure|with pleasure)!+|com certeza\.(?=\s)|(?:(?:que )?(?:[óo]tima|excelente|boa) (?:pergunta|d[úu]vida)|(?:that['’]s a |what a )?(?:great|excellent|good) question)(?:, ?\p{L}+)?[!.]+)\s*/iu;

/** Offers of help that close an answer: the last sentence, from where a sentence starts to the end. */
const CLOSER =
  /(?:^|(?<=[.!?…)\]]|\p{Extended_Pictographic}|\ufe0f)\s+|(?<=\S)\s*\n\s*)(?:espero (?:que isso (?:te |lhe |o |a )?ajude|ter ajudado)|fique à vontade para|sinta-se à vontade para|(?:estou|estamos|fico|ficamos) (?:sempre )?à (?:sua )?(?:inteira )?disposição|se (?:precisar de|tiver) (?:mais )?(?:algo|alguma|qualquer)(?: outra)?[^.!?\n]*?, (?:é só|estou|estamos|fique|conte|me avise)|i hope (?:this|that) helps|(?:please )?(?:feel|don['’]t hesitate) (?:free )?to|let me know if you (?:have|need) any)(?=[\s,.!?]|$)[^.!?\n]*[.!?…]*(?:\s|\p{Extended_Pictographic}|\ufe0f)*$/iu;

/** Where a sentence starts inside a message. */
const START = String.raw`(^|[.!?…]\s+|\n\s*)`;

const FILLER = new RegExp(
  `${START}(?:no fim das contas|em sua essência|in essence|at its core|when all is said and done), `,
  "giu",
);

/** "No final do dia" also says when: it goes only from a sentence that promises or schedules nothing. */
const END_OF_DAY = new RegExp(`${START}(?:no final do dia|at the end of the day), (?=([^.!?\\n]*))`, "giu");
const HAPPENS =
  /(?<!\p{L})(?:te|lhe|nós|vou|vamos|vai|irei|iremos|envi\p{L}+|mand\p{L}+|entreg\p{L}+|retorn\p{L}+|lig\p{L}+|cheg\p{L}+|fech\p{L}+|abr\p{L}+|avis\p{L}+|pass\p{L}+|termin\p{L}+|pront\p{L}+|confirm\p{L}+|respond\p{L}+|will|i['’]ll|we['’]ll|send\p{L}*|call\p{L}*|deliver\p{L}*|close\p{L}*|open\p{L}*|ready)(?!\p{L})/iu;

const NOT_JUST_PT = new RegExp(
  `${START}(?:isso|isto|este|esta|ele|ela) não é (?:apenas|só|somente) ([^.!?\\n]*?), (?:mas )?é (?=\\S)`,
  "giu",
);
const NOT_JUST_EN = new RegExp(
  `${START}(?:this|that|it)(?: is not|['’]s not| isn['’]t) (?:just|only|merely) ([^.!?\\n]*?), (?:but )?it['’]?s (?=\\S)`,
  "giu",
);

/** The first letter of a sentence that lost its start; never an address's nor a name written its own way (iPhone). */
function capitalizeAt(text: string, at: number): string {
  const word = /^\p{Ll}+(?=[\s,;!?]|\.(?:\s|$)|$)/u.exec(text.slice(at));
  return word ? text.slice(0, at) + text.charAt(at).toLocaleUpperCase("pt-BR") + text.slice(at + 1) : text;
}

/** `pattern`'s matches left out (its first group, what came before the sentence, stays) where `drop` says so. */
function dropStarts(text: string, pattern: RegExp, drop: (detail: string) => boolean): string {
  let out = text;
  // From the end, so the places of the matches before stay true.
  for (const match of [...text.matchAll(pattern)].reverse()) {
    if (!drop(match[2] ?? "")) continue;
    const at = match.index + (match[1] ?? "").length;
    out = capitalizeAt(out.slice(0, at) + out.slice(match.index + match[0].length), at);
  }
  return out;
}

export function humanizeWhatsAppText(input: string): string {
  const original = input.trim();
  let text = original;
  for (let next = text.replace(OPENER, ""); next !== text; next = text.replace(OPENER, "")) text = next;
  text = dropStarts(text, FILLER, () => true);
  text = dropStarts(text, END_OF_DAY, (rest) => !FACT.test(rest) && !HAPPENS.test(rest));
  const plain = (said: string) => !FACT.test(said);
  text = text.replace(NOT_JUST_PT, (all, before: string, x: string) => (plain(x) ? `${before}É ` : all));
  text = text.replace(NOT_JUST_EN, (all, before: string, x: string) => (plain(x) ? `${before}It's ` : all));
  for (;;) {
    const next = text.replace(CLOSER, (said) => (FACT.test(said) ? said : "")).trimEnd();
    if (next === text) break;
    text = next;
  }
  return text.trim() || original;
}
