/**
 * Entrada do script da página web da VPS (#160): liga `startPage` ao navegador. O comportamento fica em `app.ts`.
 */
import { startPage } from "./app.ts";

startPage({
  document,
  fetch: (input, init) => window.fetch(input, init),
  origin: window.location.origin,
  now: () => Date.now(),
  setTimeout: (run, ms) => window.setTimeout(run, ms),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
  writeClipboard: (text) => navigator.clipboard.writeText(text),
  prefersDark: window.matchMedia("(prefers-color-scheme: dark)").matches,
});
