// Variante "sidecar": o fff-node fica fora do executável. No binário compilado ele é
// carregado de `node_modules/` ao lado do .exe (ou de FFF_NODE_MODULES_DIR), como faria
// o sidecar do Tauri com os arquivos em `resources`. No `bun run`, resolve normalmente.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createFffEngine, type FffModule } from "./fff.ts";
import { isCompiled } from "./runtime.ts";

function loadFff(): FffModule {
  if (!isCompiled()) {
    // No `bun run`, resolução normal a partir desta pasta.
    return createRequire(import.meta.path)(["@ff-labs", "fff-node"].join("/")) as FffModule;
  }
  // No binário compilado, o especificador "nu" a partir da pasta do .exe não resolve
  // (Bun 1.4.5), nem a pasta do pacote; o caminho absoluto do arquivo de entrada resolve. Caminho dinâmico:
  // o bundler não segue este require, então nada do fff entra no .exe.
  const base = process.env.FFF_NODE_MODULES_DIR ?? join(dirname(process.execPath), "node_modules");
  const require = createRequire(join(base, "noop.js"));
  return require(join(base, "@ff-labs", "fff-node", "dist", "index.cjs")) as FffModule;
}

export const createEngine = () => createFffEngine("fff-sidecar", loadFff());
