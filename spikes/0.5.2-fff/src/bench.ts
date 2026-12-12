// Mede indexação e busca fuzzy de arquivos. Roda igual em `bun run` e no binário compilado.
// Uso: bench [--engine fff-static|fff-sidecar|rg|all (ou lista com vírgula)] [--root <pasta>] [--json]
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isCompiled } from "./runtime.ts";
import type { Engine } from "./types.ts";

const processStart = performance.now();

const QUERIES = ["claude", "adr stack", "fundacao", "tokens.css", "pkgjson"] as const;
const LIMIT = 20;
const REPEAT = 25;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

function findRepoRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

async function loadEngine(name: string): Promise<Engine> {
  if (name === "fff-static") return (await import("./fff-static.ts")).createEngine();
  if (name === "fff-sidecar") return (await import("./fff-sidecar.ts")).createEngine();
  if (name === "rg") return (await import("./rg.ts")).createRgEngine();
  throw new Error(`engine desconhecida: ${name}`);
}

interface QueryResult {
  query: string;
  total: number;
  firstMs: number;
  medianMs: number;
  top3: string[];
}

interface EngineResult {
  engine: string;
  nativePath?: string | null;
  loadMs: number;
  indexMs: number;
  files: number;
  queries: QueryResult[];
  error?: string;
}

async function runEngine(name: string, root: string): Promise<EngineResult> {
  const t0 = performance.now();
  let engine: Engine;
  try {
    engine = await loadEngine(name);
  } catch (cause) {
    return { engine: name, loadMs: 0, indexMs: 0, files: 0, queries: [], error: String(cause) };
  }
  const loadMs = performance.now() - t0;
  try {
    const t1 = performance.now();
    const files = await engine.index(root);
    const indexMs = performance.now() - t1;
    const queries: QueryResult[] = [];
    for (const query of QUERIES) {
      const times: number[] = [];
      let hits = engine.search(query, LIMIT);
      for (let i = 0; i < REPEAT; i++) {
        const t = performance.now();
        hits = engine.search(query, LIMIT);
        times.push(performance.now() - t);
      }
      queries.push({
        query,
        total: hits.total,
        firstMs: times[0] ?? 0,
        medianMs: median(times),
        top3: hits.paths.slice(0, 3),
      });
    }
    return { engine: name, nativePath: engine.nativePath, loadMs, indexMs, files, queries };
  } catch (cause) {
    return { engine: name, loadMs, indexMs: 0, files: 0, queries: [], error: String(cause) };
  } finally {
    engine.dispose();
  }
}

const engineArg = arg("engine") ?? "all";
const root = resolve(arg("root") ?? findRepoRoot(process.cwd()));
const names = engineArg === "all" ? ["fff-static", "fff-sidecar", "rg"] : engineArg.split(",");
const compiled = isCompiled();

const results: EngineResult[] = [];
for (const name of names) results.push(await runEngine(name, root));

const report = {
  mode: compiled ? "compilado" : "bun run",
  bun: Bun.version,
  platform: `${process.platform}-${process.arch}`,
  root,
  startupMs: processStart,
  results,
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report));
} else {
  console.log(`modo: ${report.mode} | bun ${report.bun} | ${report.platform}`);
  console.log(`raiz: ${root}`);
  for (const r of results) {
    console.log(`\n[${r.engine}]`);
    if (r.error) {
      console.log(`  ERRO: ${r.error}`);
      continue;
    }
    console.log(`  nativo: ${r.nativePath ?? "(não encontrado)"}`);
    console.log(`  carga do módulo: ${r.loadMs.toFixed(1)} ms`);
    console.log(`  indexação: ${r.indexMs.toFixed(1)} ms (${r.files} arquivos)`);
    for (const q of r.queries) {
      console.log(
        `  "${q.query}": ${q.total} resultados, mediana ${q.medianMs.toFixed(3)} ms, 1ª ${q.firstMs.toFixed(3)} ms -> ${q.top3.join(", ")}`,
      );
    }
  }
}
if (results.some((r) => r.error)) process.exitCode = 1;
