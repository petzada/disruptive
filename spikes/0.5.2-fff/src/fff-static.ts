// Variante "static": import estático, o `bun build --compile` embute o JS do fff-node
// e o addon do ffi-rs (.node), mas NÃO o fff_c.dll (resolvido em tempo de execução).
import * as fff from "@ff-labs/fff-node";
import { createFffEngine } from "./fff.ts";

export const createEngine = () => createFffEngine("fff-static", fff);
