// Spike 0.5.3: Claude Agent SDK on Bun (and on `bun build --compile`).
// Steps: start a session with the existing ~/.claude login, stream "diga oi",
// interrupt a longer turn, then resume the session by id in a new query.
//
// Usage:
//   bun run spike.ts [--exe=sdk|installed|<path>] [--model=claude-haiku-5-5]
//   dist/spike.exe   [--exe=sdk|installed|<path>]
//
// --exe=sdk        let the SDK resolve its bundled native binary (default)
// --exe=installed  use the Claude Code CLI installed on the machine (PATH)
// --exe=sibling    use claude.exe next to the running executable (sidecar packaging)
// --exe=<path>     use this executable
//
// Never prints credentials. User paths are printed with the home dir as `~`.

import { existsSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { query, type Options, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k ?? "", v.join("=")] as const;
  }),
);
const MODEL = args.get("model") || "claude-haiku-5-5";
const EXE_MODE = args.get("exe") || "sdk";

const home = homedir();
// Neutral empty cwd, so no repo CLAUDE.md or project memory reaches the prompt.
const WORKDIR = join(tmpdir(), "spike-0.5.3-claude-sdk");
mkdirSync(WORKDIR, { recursive: true });
const tilde = (s: string) => s.split(home).join("~");
const t0 = performance.now();
const ms = (from: number) => `${Math.round(performance.now() - from)} ms`;
const log = (step: string, msg: string) => console.log(`[${ms(t0).padStart(9)}] ${step.padEnd(10)} ${tilde(msg)}`);

function resolveInstalledClaude(): string | undefined {
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const fromPath = Bun.which(exe);
  if (fromPath) return fromPath;
  const local = join(home, ".local", "bin", exe);
  return existsSync(local) ? local : undefined;
}

function executableOption(): Pick<Options, "pathToClaudeCodeExecutable"> {
  if (EXE_MODE === "sdk") return {};
  if (EXE_MODE === "installed") {
    const p = resolveInstalledClaude();
    if (!p) throw new Error("Claude Code CLI not found on PATH nor in ~/.local/bin");
    return { pathToClaudeCodeExecutable: p };
  }
  if (EXE_MODE === "sibling") {
    const p = join(dirname(process.execPath), process.platform === "win32" ? "claude.exe" : "claude");
    if (!existsSync(p)) throw new Error(`no claude executable next to ${process.execPath}`);
    return { pathToClaudeCodeExecutable: p };
  }
  return { pathToClaudeCodeExecutable: EXE_MODE };
}

// Streaming input: one long-lived query fed by a push queue, as the ADE will do per thread.
function inputQueue() {
  const pending: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    push(text: string) {
      pending.push({
        type: "user",
        message: { role: "user", content: text },
        parent_tool_use_id: null,
      } as SDKUserMessage);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *iterable(): AsyncGenerator<SDKUserMessage> {
      while (true) {
        while (pending.length > 0) yield pending.shift() as SDKUserMessage;
        if (closed) return;
        await new Promise<void>((r) => (wake = r));
        wake = undefined;
      }
    },
  };
}

// The child CLI inherits the parent's env. When this spike runs inside another Claude Code
// session (or the desktop app), vars like ANTHROPIC_BASE_URL, CLAUDECODE and CLAUDE_CODE_*
// would route the child through the host instead of the ~/.claude login. Strip them all.
let envReported = false;
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(ANTHROPIC_|CLAUDE)/i.test(k) && k !== "CLAUDE_CONFIG_DIR") dropped.push(k);
    else env[k] = v;
  }
  // Without this, the login's claude.ai connectors load after the first turn and their
  // tool/instruction deltas were ~667k tokens on the 2nd turn of the first run (~$0.67).
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  if (dropped.length > 0 && !envReported) {
    envReported = true;
    log("env", `dropped ${dropped.length} inherited ANTHROPIC_*/CLAUDE* vars (names only): ${dropped.sort().join(",")}`);
  }
  return env;
}

function baseOptions(): Options {
  return {
    model: MODEL,
    env: cleanEnv(),
    thinking: { type: "disabled" },
    effort: "low",
    includePartialMessages: true,
    // No tools and no settings files: minimal cost and no user hooks/MCP during the spike.
    // Auth does not depend on settingSources: the CLI reads the login from ~/.claude anyway.
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    cwd: WORKDIR,
    ...executableOption(),
    stderr: (data: string) => {
      const line = data.trim();
      if (line) log("stderr", line.slice(0, 300));
    },
  };
}

interface TurnResult {
  text: string;
  firstTokenMs?: number;
  totalMs: number;
  subtype?: string;
  costUsd?: number;
  sessionId?: string;
}

/** Reads messages until the next `result`, timing the first text delta. */
async function readTurn(it: AsyncIterator<SDKMessage>, label: string, onDelta?: (text: string) => void): Promise<TurnResult> {
  const start = performance.now();
  let firstTokenMs: number | undefined;
  let text = "";
  let deltas = 0;
  while (true) {
    const next = await it.next();
    if (next.done) return { text, firstTokenMs, totalMs: performance.now() - start, subtype: "stream-ended" };
    const m = next.value;
    if (m.type === "system" && m.subtype === "init") {
      log(label, `init: session_id=${m.session_id} model=${m.model} claude_code_version=${m.claude_code_version ?? "?"} apiKeySource=${m.apiKeySource}`);
    } else if (m.type === "stream_event") {
      const e = m.event;
      if (e.type === "content_block_delta" && e.delta.type === "text_delta") {
        if (firstTokenMs === undefined) {
          firstTokenMs = performance.now() - start;
          log(label, `first text delta after ${Math.round(firstTokenMs)} ms`);
        }
        deltas++;
        text += e.delta.text;
        onDelta?.(text);
      }
    } else if (m.type === "result") {
      const r = {
        text,
        firstTokenMs,
        totalMs: performance.now() - start,
        subtype: m.subtype,
        costUsd: m.total_cost_usd,
        sessionId: m.session_id,
      };
      const u = m.usage;
      log(
        label,
        `result: subtype=${m.subtype} is_error=${m.is_error} deltas=${deltas} total=${Math.round(r.totalMs)} ms cost=$${m.total_cost_usd.toFixed(5)} tokens in=${u.input_tokens} cache_read=${u.cache_read_input_tokens} cache_write=${u.cache_creation_input_tokens} out=${u.output_tokens}`,
      );
      for (const [model, mu] of Object.entries(m.modelUsage)) {
        log(label, `  modelUsage ${model}: in=${mu.inputTokens} out=${mu.outputTokens} cache_read=${mu.cacheReadInputTokens} cache_write=${mu.cacheCreationInputTokens} cost=$${mu.costUSD.toFixed(5)}`);
      }
      return r;
    }
  }
}

async function main() {
  log("env", `runtime=Bun ${Bun.version} platform=${process.platform}-${process.arch} compiled=${/\$bunfs|~BUN/.test(decodeURIComponent(import.meta.url))}`);
  log("env", `import.meta.url=${import.meta.url}`);
  log("env", `model=${MODEL} exe=${EXE_MODE} -> ${baseOptions().pathToClaudeCodeExecutable ?? "(SDK default: bundled native binary)"}`);
  if (process.env.ANTHROPIC_API_KEY) log("env", "WARNING: ANTHROPIC_API_KEY is set; unset it to test the ~/.claude login");

  // --- Query 1: "diga oi" + interrupt, on one streaming-input session ---
  const input = inputQueue();
  const q1: Query = query({ prompt: input.iterable(), options: baseOptions() });
  const it1 = q1[Symbol.asyncIterator]();

  input.push("diga oi");
  const hi = await readTurn(it1, "turn1");
  log("turn1", `text: ${JSON.stringify(hi.text.trim())}`);
  const sessionId = hi.sessionId;
  if (!sessionId) throw new Error("no session id");

  input.push("Conte de 1 a 300 por extenso, um número por linha, sem comentários.");
  let interruptAt: number | undefined;
  let interruptPromise: Promise<unknown> | undefined;
  const long = await readTurn(it1, "turn2", (soFar) => {
    if (interruptAt === undefined && soFar.length > 80) {
      interruptAt = performance.now();
      log("turn2", `interrupting after ${soFar.length} chars`);
      interruptPromise = q1.interrupt();
    }
  });
  const receipt = await interruptPromise;
  log(
    "turn2",
    `interrupt: requested=${interruptAt !== undefined} result_subtype=${long.subtype} interrupt->result=${interruptAt ? ms(interruptAt) : "n/a"} chars_received=${long.text.length} receipt=${JSON.stringify(receipt ?? null)}`,
  );
  // The same query must accept the next queued message after an interrupt.
  input.push("Agora diga tchau, em uma palavra.");
  const after = await readTurn(it1, "turn3");
  log("turn3", `same query after interrupt: subtype=${after.subtype} text: ${JSON.stringify(after.text.trim())}`);

  input.close();
  q1.close();

  // --- Query 2: a fresh process resumes the session by id (like reopening the app) ---
  const q2 = query({
    prompt: "Repita, palavra por palavra, a minha primeira mensagem desta conversa.",
    options: { ...baseOptions(), resume: sessionId },
  });
  const resumed = await readTurn(q2[Symbol.asyncIterator](), "resume");
  log("resume", `session_id same=${resumed.sessionId === sessionId} text: ${JSON.stringify(resumed.text.trim())}`);

  // total_cost_usd is cumulative for the session: the resumed process restores it.
  const total = resumed.costUsd ?? 0;
  log("summary", `first_token(turn1)=${Math.round(hi.firstTokenMs ?? -1)} ms total(turn1)=${Math.round(hi.totalMs)} ms first_token(resume)=${Math.round(resumed.firstTokenMs ?? -1)} ms total(resume)=${Math.round(resumed.totalMs)} ms cost~$${total.toFixed(5)} wall=${ms(t0)}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    log("error", err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    process.exit(1);
  },
);
