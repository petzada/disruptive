// O identificador vem do turno verificado. Não aceitamos autoria nos argumentos da ferramenta.
export function signedBody(body: string, botId: string) {
  const text = body.replace(/^\x3c!-- bot -->\r?\n<sub>Bot [a-f0-9-]+<\/sub>[ \t]*$/gm, "").trim();
  return `${text ? `${text}\n\n` : ""}<!-- bot -->\n<sub>Bot ${botId}</sub>`;
}
