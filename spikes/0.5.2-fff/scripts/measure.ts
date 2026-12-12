// Roda o bench várias vezes, cada uma num processo novo (indexação "a frio" no processo),
// em `bun run` e no binário compilado, e imprime tabelas em Markdown.
// Uso: bun scripts/measure.ts [--root <pasta>] [--runs 5]
// Pré-requisito: `bun scripts/build.ts` (gera dist/bench.exe e dist/node_modules).
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

interface QueryResult {
  query: string;
  total: number;
  medianMs: number;
}
interface EngineResult {
  engine: string;
  loadMs: number;
  indexMs: number;
  files: number;
  queries: QueryResult[];
  error?: string;
}
interface Report {
  mode: string;
  startupMs: number;
  results: EngineResult[];
}

const spikeDir = join(import.meta.dir, "..");
const argValue = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};
const root = resolve(argValue("root") ?? join(spikeDir, "..", ".."));
const runs = Number(argValue("runs") ?? 5);
const exe = join(spikeDir, "dist", "bench.exe");
if (!existsSync(exe)) throw new Error("dist/bench.exe não existe: rode `bun scripts/build.ts` antes");

const MODES = [
  { label: "bun run", cmd: ["bun", "run", join(spikeDir, "src", "bench.ts")] },
  { label: "compilado", cmd: [exe] },
] as const;
const ENGINES = ["fff-static", "fff-sidecar", "rg"] as const;

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
};
const fmt = (n: number) => (n >= 10 ? n.toFixed(0) : n.toFixed(2));

console.log(`Raiz: \`${root}\` | ${runs} execuções por linha (mediana; mín–máx da indexação)\n`);
console.log("| Modo | Engine | Arquivos | Carga do módulo (ms) | Indexação (ms) | Busca, mediana por consulta (ms) |");
console.log("|---|---|---|---|---|---|");
for (const mode of MODES) {
  for (const engine of ENGINES) {
    const reports: EngineResult[] = [];
    let error: string | undefined;
    for (let i = 0; i < runs; i++) {
      const proc = Bun.spawnSync([...mode.cmd, "--engine", engine, "--root", root, "--json"], {
        cwd: spikeDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const line = proc.stdout.toString().trim().split(/\r?\n/).pop() ?? "";
      try {
        const report = JSON.parse(line) as Report;
        const result = report.results[0];
        if (!result) throw new Error("sem resultado");
        if (result.error) {
          error = result.error;
          break;
        }
        reports.push(result);
      } catch {
        error = `saída inválida: ${proc.stderr.toString().trim().split(/\r?\n/)[0] ?? line}`;
        break;
      }
    }
    if (error || reports.length === 0) {
      console.log(`| ${mode.label} | ${engine} | — | — | — | falhou: ${error?.split("\n")[0]} |`);
      continue;
    }
    const index = reports.map((r) => r.indexMs);
    const first = reports[0] as EngineResult;
    const perQuery = first.queries
      .map((q, qi) => {
        const m = median(reports.map((r) => r.queries[qi]?.medianMs ?? 0));
        return `\`${q.query}\` ${fmt(m)} (${q.total})`;
      })
      .join("; ");
    console.log(
      `| ${mode.label} | ${engine} | ${first.files} | ${fmt(median(reports.map((r) => r.loadMs)))} | ${fmt(median(index))} (${fmt(Math.min(...index))}–${fmt(Math.max(...index))}) | ${perQuery} |`,
    );
  }
}
