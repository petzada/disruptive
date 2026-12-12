/** The summary of a compaction, with a fake API and a fake Agent SDK: no model is called. */
import { describe, expect, test } from "bun:test";

import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import { make } from "./ClaudeSummarizer.ts";

const request = {
  threadId: "t",
  cwd: "C:\\repo",
  model: "claude-opus-5-5",
  sessionId: "session-1",
  transcript: "User:\noi",
};

/** A fake `query()` that answers the hidden turn with `answer`. */
const fakeQuery = (answer: string) => {
  const calls: Array<{ options: Options; prompt: string }> = [];
  const query = ({ prompt, options = {} }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const entry = { options, prompt: "" };
    calls.push(entry);
    async function* run() {
      for await (const message of prompt) {
        const content = message.message.content;
        entry.prompt =
          typeof content === "string" ? content : content.map((b) => (b.type === "text" ? b.text : "")).join("");
        break;
      }
      yield { type: "result", subtype: "success", is_error: false, result: answer };
    }
    const iterator = run();
    return Object.assign(iterator, { close: () => {} }) as unknown as Query;
  };
  return { calls, query };
};

describe("ClaudeSummarizer", () => {
  test("with an API key: Haiku through the API, with the transcript and the instruction", async () => {
    const seen: Array<{ key: string; system: string; transcript: string }> = [];
    const fake = fakeQuery("não deveria rodar");
    const summarizer = make({
      apiKey: () => "sk-test",
      callApi: async (key, system, transcript) => {
        seen.push({ key, system, transcript });
        return "## Objective\nx".repeat(4);
      },
      query: fake.query,
      resolveExecutable: () => "C:\\fake\\claude.exe",
    });
    const result = await summarizer.summarize({ ...request, previousSummary: "resumo antigo" });
    expect(result.via).toBe("api");
    expect(result.tokens).toBe(Math.ceil(result.summary.length / 4));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.transcript).toBe("User:\noi");
    expect(seen[0]?.system).toContain("## Next steps");
    expect(seen[0]?.system).toContain("resumo antigo");
    expect(fake.calls).toHaveLength(0);
  });

  test("without a key, or when the API fails: a hidden turn of Claude Code, forked and with no tools", async () => {
    for (const options of [
      { apiKey: () => null },
      {
        apiKey: () => "sk-test",
        callApi: () => Promise.reject(new Error("401")),
      },
    ]) {
      const fake = fakeQuery("  ## Objective\nseguir  ");
      const summarizer = make({
        ...options,
        query: fake.query,
        resolveExecutable: () => "C:\\fake\\claude.exe",
        env: { PATH: "/bin", ANTHROPIC_API_KEY: "k" },
      });
      const result = await summarizer.summarize(request);
      expect(result).toEqual({ summary: "## Objective\nseguir", tokens: 5, via: "provider" });
      expect(fake.calls).toHaveLength(1);
      const call = fake.calls[0];
      expect(call?.options).toMatchObject({
        cwd: "C:\\repo",
        resume: "session-1",
        forkSession: true,
        persistSession: false,
        tools: [],
        maxTurns: 1,
        model: "claude-opus-5-5",
        pathToClaudeCodeExecutable: "C:\\fake\\claude.exe",
      });
      expect(call?.options.env?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(call?.prompt).toContain("## Objective");
    }
  });

  test("the hidden turn fails without a session or without Claude Code", async () => {
    const summarizer = make({ apiKey: () => null, query: fakeQuery("x").query, resolveExecutable: () => undefined });
    await expect(summarizer.summarize(request)).rejects.toThrow("Claude Code not found");
    const { sessionId: _omit, ...withoutSession } = request;
    await expect(summarizer.summarize(withoutSession)).rejects.toThrow("no agent session");
  });
});
