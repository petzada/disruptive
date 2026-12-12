// Runs the Tauri benchmark app (real WebView2) and prints a short summary.
// Usage: bun scripts/run-bench.ts [output.json]
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const out = resolve(process.argv[2] ?? "results/webview2.json");
const exe = resolve("src-tauri/target/release/ghostty-bench.exe");
const proc = Bun.spawn([exe], {
  env: { ...process.env, BENCH_OUT: out, BENCH_TIMEOUT_SECS: "400" },
  stdout: "ignore",
  stderr: "inherit",
});
const code = await proc.exited;
if (code !== 0) {
  console.error(`ghostty-bench saiu com código ${code}`);
  process.exit(code);
}

interface Frames {
  frames: number;
  avgFps: number;
  p5Fps: number;
  maxIntervalMs: number;
  framesOver50ms: number;
  workP95Ms?: number;
}
const data = JSON.parse(readFileSync(out, "utf8")) as {
  userAgent: string;
  scrollbackProbe: unknown[];
  results: Array<Record<string, unknown>>;
};
console.log(data.userAgent);
console.log("scrollback:", JSON.stringify(data.scrollbackProbe));
const row = (label: string, f: Frames | undefined) =>
  f
    ? `  ${label.padEnd(11)} frames=${f.frames} média=${f.avgFps}fps p5=${f.p5Fps}fps max=${f.maxIntervalMs}ms >50ms=${f.framesOver50ms}${f.workP95Ms === undefined ? "" : ` trabalho p95=${f.workP95Ms}ms`}`
    : `  ${label}: -`;
for (const r of data.results) {
  console.log(`${r.engine} ${JSON.stringify(r.info)}${r.error ? ` ERRO: ${r.error}` : ""}`);
  console.log(row("streaming", r.stream as Frames));
  console.log(`  escrita    10k linhas de uma vez: ${r.bulkWriteMs} ms (1ª pintura ${r.bulkFirstPaintMs} ms), linhas no buffer=${JSON.stringify(r.buffer)}`);
  console.log(row("scroll 10", r.scroll10 as Frames));
  console.log(row("scroll pág", r.scrollPage as Frames));
  console.log(`  primeira/última linha visíveis: ${r.firstLineVisible}/${r.lastLineVisible}`);
}
console.log(`JSON completo: ${out}`);
