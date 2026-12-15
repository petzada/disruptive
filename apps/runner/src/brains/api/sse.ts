/**
 * Server-sent events from a streamed HTTP body, one `{event, data}` per blank-line-separated block. Comments and
 * unknown fields are skipped. A runaway line (no newline for `MAX_LINE_CHARS`) ends the stream as broken: nothing is
 * buffered without limit.
 */

export const MAX_SSE_LINE_CHARS = 1024 * 1024;

export interface SseEvent {
  readonly event: string;
  readonly data: string;
}

export class SseOverflow extends Error {}

export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let data: string[] = [];
  const take = (line: string): SseEvent | undefined => {
    if (line === "") {
      if (data.length === 0 && event === "") return undefined;
      const out = { event: event || "message", data: data.join("\n") };
      event = "";
      data = [];
      return out;
    }
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    return undefined;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        const out = take(line);
        if (out) yield out;
        nl = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_SSE_LINE_CHARS) throw new SseOverflow();
    }
    buffer += decoder.decode();
    if (buffer) {
      const out = take(buffer.replace(/\r$/, ""));
      if (out) yield out;
    }
    const last = take("");
    if (last) yield last;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // a read still pending (the body was aborted): the stream is gone anyway
    }
  }
}
