// Engine principal: @ff-labs/fff-node (Rust, carregado via ffi-rs).
import type { FileFinder } from "@ff-labs/fff-node";
import type { Engine } from "./types.ts";

export type FffModule = typeof import("@ff-labs/fff-node");

export function createFffEngine(name: string, fff: FffModule): Engine {
  const { FileFinder } = fff;
  let finder: FileFinder | undefined;
  return {
    name,
    nativePath: fff.findBinary(),
    async index(root) {
      const created = FileFinder.create({
        basePath: root,
        disableMmapCache: true,
        disableContentIndexing: true,
        disableWatch: true,
        aiMode: false,
      });
      if (!created.ok) throw new Error(`FileFinder.create falhou: ${created.error}`);
      finder = created.value;
      const ready = await finder.waitForIndexReady(15_000);
      if (!ready.ok) throw new Error(`waitForIndexReady falhou: ${ready.error}`);
      if (!ready.value) throw new Error("a indexação passou de 15 s");
      const progress = finder.getScanProgress();
      if (!progress.ok) throw new Error(`getScanProgress falhou: ${progress.error}`);
      return progress.value.scannedFilesCount;
    },
    search(query, limit) {
      if (!finder) throw new Error("índice não criado");
      const result = finder.fileSearch(query, { pageSize: limit });
      if (!result.ok) throw new Error(`fileSearch falhou: ${result.error}`);
      return {
        total: result.value.totalMatched,
        paths: result.value.items.map((item) => item.relativePath.replaceAll("\\", "/")),
      };
    },
    dispose() {
      finder?.destroy();
      finder = undefined;
    },
  };
}
