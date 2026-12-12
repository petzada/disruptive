/** Verdadeiro quando roda de dentro de um executável gerado por `bun build --compile`. */
export function isCompiled(): boolean {
  return import.meta.path.includes("~BUN") || import.meta.path.includes("$bunfs");
}
