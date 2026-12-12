// Synthetic output: 10k lines mixing 16/256/truecolor SGR, bold/italic/underline,
// long lines that soft-wrap, and unicode (accents, box drawing, CJK wide, emoji).
const ESC = "\x1b[";
const WORDS = [
  "ação", "compilação", "naïve", "über", "日本語", "中文字符", "한국어", "λ", "→", "✓", "✗",
  "🚀", "📦", "│", "└──", "├──", "█▓▒░", "αβγδ", "error", "warning", "info", "src/app.ts:42:7",
];

function word(i: number): string {
  return WORDS[i % WORDS.length] ?? "";
}

export function makeLine(i: number): string {
  const n = i + 1;
  switch (i % 8) {
    case 0:
      return `${ESC}1;32m✓${ESC}0m ${ESC}90m[${String(n).padStart(5, "0")}]${ESC}0m test ${word(i)} passou em ${ESC}33m${(i % 97) + 1}ms${ESC}0m`;
    case 1:
      return `${ESC}38;5;${i % 256}m256 cores ${i % 256}${ESC}0m ${ESC}48;5;${(i * 7) % 256}m fundo ${ESC}0m linha ${n} ${word(i)} ${word(i + 3)}`;
    case 2:
      return `${ESC}38;2;${i % 256};${(i * 3) % 256};${(i * 5) % 256}mtruecolor${ESC}0m ${ESC}3mitálico${ESC}0m ${ESC}4msublinhado${ESC}0m ${ESC}9mriscado${ESC}0m linha ${n}`;
    case 3: {
      // Long line: ~3x the 160-ish column width, forces soft wrap.
      const parts: string[] = [];
      for (let k = 0; k < 40; k++) parts.push(`${ESC}3${k % 8}m${word(i + k)}${ESC}0m`);
      return `linha longa ${n}: ${parts.join(" ")} ${"=".repeat(200)}`;
    }
    case 4:
      return `${ESC}1;31merror${ESC}0m[E${String(i % 9999).padStart(4, "0")}]: algo deu errado em ${ESC}36msrc/módulo_${i % 50}.ts:${i % 300}:${i % 80}${ESC}0m — 日本語テキスト 🚀 linha ${n}`;
    case 5:
      return `  ${ESC}2m│${ESC}0m ${"├── ".repeat((i % 4) + 1)}${word(i)}/${word(i + 1)}.ts ${ESC}35m${(i * 13) % 10000} B${ESC}0m`;
    case 6:
      return `${ESC}7m inverso ${ESC}0m ${ESC}1mnegrito${ESC}0m ${ESC}1;3mnegrito itálico${ESC}0m emoji 👩‍💻 🇧🇷 linha ${n}`;
    default:
      return `[${new Date(1_700_000_000_000 + i * 1000).toISOString()}] INFO requisição ${n} concluída em ${(i * 31) % 900}ms ✓`;
  }
}

export const LINE_COUNT = 10_000;

export function makeLines(count = LINE_COUNT): string[] {
  return Array.from({ length: count }, (_, i) => makeLine(i));
}

/** Splits the stream into ~size-byte chunks on line boundaries, like a PTY reader would. */
export function chunkLines(lines: readonly string[], linesPerChunk: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += linesPerChunk) {
    chunks.push(`${lines.slice(i, i + linesPerChunk).join("\r\n")}\r\n`);
  }
  return chunks;
}
