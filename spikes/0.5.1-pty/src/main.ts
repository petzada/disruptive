// Spike 0.5.1: PTY (ConPTY) com a API de terminal do próprio Bun, rodando do binário compilado.
// Passos: spawn, input -> output, resize, saída natural com exit code, kill (com árvore de processos).
// Imprime cada passo com tempos e, no fim, um resumo em JSON.

type StepResult = { step: string; ok: boolean; ms: number; detail: string };

const results: StepResult[] = [];
const t0 = performance.now();
const now = () => performance.now();
const fmt = (ms: number) => `${ms.toFixed(1)} ms`;

function record(step: string, ok: boolean, ms: number, detail: string) {
  results.push({ step, ok, ms, detail });
  console.log(`${ok ? "OK  " : step.includes("informativo") ? "INFO" : "FAIL"} ${step.padEnd(28)} ${fmt(ms).padStart(10)}  ${detail}`);
}

// Remove sequências ANSI/OSC para procurar texto no output.
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][0-9A-Za-z]|\x1b[=>]/g;
const strip = (s: string) => s.replace(ANSI, "");

function resolveShell(): { path: string; name: string } {
  const pwsh = Bun.which("pwsh");
  if (pwsh) return { path: pwsh, name: "pwsh" };
  const ps = Bun.which("powershell.exe") ?? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  return { path: ps, name: "powershell.exe (pwsh não encontrado)" };
}

class Session {
  raw = "";
  readonly decoder = new TextDecoder();
  readonly term: Bun.Terminal;
  readonly proc: Bun.Subprocess;
  ptyExit: { code: number; at: number } | null = null;
  private waiters: Array<() => void> = [];

  constructor(shell: string, cols: number, rows: number) {
    this.term = new Bun.Terminal({
      cols,
      rows,
      data: (_t, data) => {
        this.raw += this.decoder.decode(data, { stream: true });
        for (const w of this.waiters.splice(0)) w();
      },
      exit: (_t, code) => {
        this.ptyExit = { code, at: now() };
      },
    });
    this.proc = Bun.spawn([shell, "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass"], {
      terminal: this.term,
      env: { ...process.env },
    });
  }

  get text() {
    return strip(this.raw);
  }

  // Espera até o texto (sem ANSI) a partir de `from` casar com o regex.
  async waitFor(re: RegExp, from: number, timeoutMs = 10_000): Promise<RegExpExecArray | null> {
    const deadline = now() + timeoutMs;
    for (;;) {
      const m = re.exec(this.text.slice(from));
      if (m) return m;
      const left = deadline - now();
      if (left <= 0) return null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 250));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  send(line: string) {
    // Enter num terminal é CR.
    this.term.write(`${line}\r`);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function childrenOf(pid: number): Promise<Array<{ pid: number; name: string }>> {
  const out = await Bun.$`powershell.exe -NoProfile -Command ${`Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`}`
    .quiet()
    .nothrow()
    .text();
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [p, ...n] = l.split(" ");
      return { pid: Number(p), name: n.join(" ") };
    });
}

async function startPing(s: Session): Promise<number | null> {
  const from = s.text.length;
  s.send("ping -t 127.0.0.1");
  await s.waitFor(/Reply from|Resposta de|Disparando|Pinging/, from, 10_000);
  const kids = await childrenOf(s.proc.pid);
  console.log(`     (filhos do shell: ${kids.map((k) => `${k.name}#${k.pid}`).join(", ") || "nenhum"})`);
  return kids.find((k) => k.name.toLowerCase() === "ping.exe")?.pid ?? null;
}

const percentile = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? Number.NaN;
};

async function main() {
  const shell = resolveShell();
  const compiled = !process.execPath.toLowerCase().endsWith("bun.exe");
  console.log("== Spike 0.5.1: PTY no Bun compilado (ConPTY) ==");
  console.log(`Bun ${Bun.version} (${Bun.revision.slice(0, 9)}) | ${process.platform}-${process.arch}`);
  console.log(`execPath: ${process.execPath} | compilado: ${compiled ? "sim" : "não"}`);
  console.log(`shell: ${shell.name} -> ${shell.path}`);
  console.log("");

  // 1) spawn + primeiro prompt
  let t = now();
  const s = new Session(shell.path, 80, 24);
  const spawnMs = now() - t;
  record("spawn", typeof s.proc.pid === "number" && s.proc.terminal !== undefined, spawnMs, `pid ${s.proc.pid}`);
  const prompt = await s.waitFor(/PS [^\r\n>]*> /, 0, 15_000);
  record("primeiro prompt", prompt !== null, now() - t, prompt ? JSON.stringify(prompt[0]) : "sem prompt");
  const conpty = s.raw.includes("\x1b[?9001h");
  console.log(`     (output contém \\e[?9001h, típico do ConPTY: ${conpty ? "sim" : "não"})`);

  // 2) input -> output (eco de marcador), 20 rodadas para latência
  const lat: number[] = [];
  let echoOk = true;
  for (let i = 0; i < 20; i++) {
    const marker = `MARCADOR_${i}_${Math.random().toString(36).slice(2, 8)}`;
    const [a, b] = [marker.slice(0, 5), marker.slice(5)];
    const from = s.text.length;
    t = now();
    // Concatena para o marcador inteiro só aparecer no output, não no eco da linha digitada.
    s.send(`echo ('${a}' + '${b}')`);
    const m = await s.waitFor(new RegExp(`(^|\\n)${marker}\\r?\\n`), from);
    if (!m) echoOk = false;
    lat.push(now() - t);
  }
  record(
    "input -> output (x20)",
    echoOk,
    percentile(lat, 50),
    `p50 ${fmt(percentile(lat, 50))}, p95 ${fmt(percentile(lat, 95))}, max ${fmt(Math.max(...lat))}`,
  );

  // 2b) UTF-8 (informativo)
  {
    const from = s.text.length;
    t = now();
    s.send(`[Console]::OutputEncoding = [Text.Encoding]::UTF8; echo ('UTF' + '=ação✓')`);
    const m = await s.waitFor(/UTF=(.*)\r?\n/, from, 5_000);
    record("utf-8 (informativo)", m?.[1] === "ação✓", now() - t, m ? `recebido ${JSON.stringify(m[1])}` : "sem resposta");
  }

  // 3) resize
  const sizeCmd = `echo ('SI' + 'ZE=' + $Host.UI.RawUI.WindowSize.Width + 'x' + $Host.UI.RawUI.WindowSize.Height)`;
  {
    let from = s.text.length;
    s.send(sizeCmd);
    const before = await s.waitFor(/SIZE=(\d+)x(\d+)/, from);
    t = now();
    s.term.resize(132, 40);
    // O resize é assíncrono no ConPTY: tenta até o shell enxergar o novo tamanho.
    let after: RegExpExecArray | null = null;
    for (let i = 0; i < 20 && !(after && after[1] === "132" && after[2] === "40"); i++) {
      from = s.text.length;
      s.send(sizeCmd);
      after = await s.waitFor(/SIZE=(\d+)x(\d+)/, from);
    }
    const ok = before?.[1] === "80" && before?.[2] === "24" && after?.[1] === "132" && after?.[2] === "40";
    record(
      "resize 80x24 -> 132x40",
      ok,
      now() - t,
      `antes ${before?.[1]}x${before?.[2]}, depois ${after?.[1]}x${after?.[2]} ($Host.UI.RawUI.WindowSize)`,
    );
    from = s.text.length;
    s.send("mode con | Select-String 'Col|Lin'");
    const mc = await s.waitFor(/(Lines|Linhas):\s*(\d+)[\s\S]*?(Columns|Colunas):\s*(\d+)/, from, 5_000);
    console.log(`     (mode con: ${mc ? `${mc[4]} colunas x ${mc[2]} linhas` : "não lido"})`);
  }

  // 4) kill() do Bun com um processo filho rodando (ping -t)
  {
    const ping = await startPing(s);
    t = now();
    s.proc.kill();
    const code = await s.proc.exited;
    record("kill()", true, now() - t, `exited=${code}, signalCode=${s.proc.signalCode}, exitCode=${s.proc.exitCode}`);
    await Bun.sleep(1000);
    const aliveAfterKill = ping ? isAlive(ping) : false;
    record(
      "filho após kill() (informativo)",
      !aliveAfterKill,
      0,
      ping ? `ping.exe#${ping} ${aliveAfterKill ? "ainda vivo (só o shell morreu)" : "encerrado"}` : "ping.exe não encontrado",
    );
    t = now();
    s.term.close();
    await Bun.sleep(1000);
    const aliveAfterClose = ping ? isAlive(ping) : false;
    record(
      "filho após terminal.close()",
      !aliveAfterClose,
      0,
      ping ? `ping.exe#${ping} ${aliveAfterClose ? "AINDA VIVO" : "encerrado (ClosePseudoConsole derruba o console)"}` : "-",
    );
    record("pty exit callback", s.ptyExit !== null, s.ptyExit ? s.ptyExit.at - t : 0, `status ${s.ptyExit?.code} (após close)`);
    if (ping && isAlive(ping)) await Bun.$`taskkill /PID ${ping} /T /F`.quiet().nothrow();
  }

  // 4b) kill da árvore inteira (taskkill /T /F), como o node-pty faz no Windows
  {
    const s3 = new Session(shell.path, 80, 24);
    await s3.waitFor(/PS [^\r\n>]*> /, 0, 15_000);
    const ping = await startPing(s3);
    t = now();
    await Bun.$`taskkill /PID ${s3.proc.pid} /T /F`.quiet().nothrow();
    const code = await s3.proc.exited;
    const ms = now() - t;
    await Bun.sleep(500);
    const alive = ping ? isAlive(ping) : false;
    record("kill da árvore (taskkill /T)", !alive, ms, `exited=${code}; ping.exe ${alive ? "AINDA VIVO" : "encerrado"}`);
    s3.term.close();
  }

  // 5) saída natural com exit code
  {
    t = now();
    const s2 = new Session(shell.path, 80, 24);
    await s2.waitFor(/PS [^\r\n>]*> /, 0, 15_000);
    const t1 = now();
    s2.send("exit 7");
    const code = await s2.proc.exited;
    record("exit 7 (saída natural)", code === 7, now() - t1, `exitCode=${code} (sessão nova pronta em ${fmt(t1 - t)})`);
    s2.term.close();
  }

  // 6) várias sessões em paralelo
  {
    t = now();
    const many = Array.from({ length: 5 }, () => new Session(shell.path, 100, 30));
    const ready = await Promise.all(many.map((m) => m.waitFor(/PS [^\r\n>]*> /, 0, 20_000)));
    const readyMs = now() - t;
    for (const m of many) m.send("exit 0");
    const codes = await Promise.all(many.map((m) => m.proc.exited));
    for (const m of many) m.term.close();
    record(
      "5 sessões em paralelo",
      ready.every(Boolean) && codes.every((c) => c === 0),
      readyMs,
      `todas com prompt; exit codes ${codes.join(",")}`,
    );
  }

  const ok = results.every((r) => r.ok || r.step.includes("informativo"));
  console.log("");
  console.log(`Total: ${fmt(now() - t0)} | resultado: ${ok ? "PASSOU" : "FALHOU"}`);
  console.log(
    `JSON: ${JSON.stringify({ bun: Bun.version, compiled, shell: shell.name, ok, results: results.map((r) => ({ ...r, ms: Math.round(r.ms * 10) / 10 })) })}`,
  );
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error("erro inesperado:", e);
  process.exit(2);
});
