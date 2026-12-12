// Plano B do ADR 0001: `rg --files` (ripgrep embarcado) + filtro fuzzy em TypeScript.
import type { Engine } from "./types.ts";

function resolveRgPath(): string {
  const fromEnv = process.env.RG_PATH;
  if (fromEnv) return fromEnv;
  const onPath = Bun.which("rg");
  if (onPath) return onPath;
  throw new Error("ripgrep não encontrado: defina RG_PATH ou ponha `rg` no PATH");
}

/**
 * Pontuação por subsequência, sem diferenciar maiúsculas.
 * Bônus para início de segmento (depois de `/`, `.`, `-`, `_`), letras consecutivas
 * e acerto no nome do arquivo. Devolve -1 quando a consulta não é subsequência.
 */
export function scoreFuzzy(query: string, path: string): number {
  const q = query.toLowerCase();
  const p = path.toLowerCase();
  const baseStart = p.lastIndexOf("/") + 1;
  let score = 0;
  let qi = 0;
  let prev = -2;
  for (let pi = 0; pi < p.length && qi < q.length; pi++) {
    if (p[pi] !== q[qi]) continue;
    let s = 1;
    if (pi === prev + 1) s += 5;
    const before = pi === 0 ? "/" : p[pi - 1];
    if (before === "/" || before === "." || before === "-" || before === "_") s += 8;
    if (pi >= baseStart) s += 2;
    score += s;
    prev = pi;
    qi++;
  }
  if (qi < q.length) return -1;
  // Caminhos curtos ganham um pouco.
  return score - p.length * 0.01;
}

export function createRgEngine(): Engine {
  let files: string[] = [];
  const rgPath = resolveRgPath();
  return {
    name: "rg",
    nativePath: rgPath,
    async index(root) {
      const proc = Bun.spawn([rgPath, "--files", "--hidden", "--glob", "!.git"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0 && code !== 1) throw new Error(`rg saiu com ${code}: ${err}`);
      files = out
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => line.replaceAll("\\", "/"));
      return files.length;
    },
    search(query, limit) {
      const hits: { path: string; score: number }[] = [];
      // Termos separados por espaço precisam casar todos (E lógico).
      const terms = query.split(/\s+/).filter((term) => term.length > 0);
      for (const path of files) {
        let score = 0;
        for (const term of terms) {
          const s = scoreFuzzy(term, path);
          if (s < 0) {
            score = -1;
            break;
          }
          score += s;
        }
        if (score >= 0) hits.push({ path, score });
      }
      hits.sort((a, b) => b.score - a.score);
      return { total: hits.length, paths: hits.slice(0, limit).map((hit) => hit.path) };
    },
    dispose() {
      files = [];
    },
  };
}
