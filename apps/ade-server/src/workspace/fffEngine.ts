/**
 * The fff engine (`@ff-labs/fff-node`, Rust through `ffi-rs`): a native index of the files and
 * folders of a root, kept fresh by its own watcher, with fuzzy ranking (spike 0.5.2).
 *
 * Loading follows the spike's "sidecar" layout: in the compiled sidecar nothing of fff is inside the
 * executable. Its JS, the `ffi-rs` addon and the `fff_c` library live in a `node_modules/` on disk
 * (`scripts/build.ts` puts it in `dist/`, Tauri ships it as `bundle.resources`), and it is required by
 * the absolute path of its entry file, the only form Bun 1.4.5 resolves from a compiled binary.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import type { FileFinder, MixedItem } from "@ff-labs/fff-node";
import type { WorkspaceEntry } from "@disruptive/contracts";

import type { SearchIndex } from "./searchIndex.ts";

export type FffModule = typeof import("@ff-labs/fff-node");

/** Folder with the fff `node_modules` of the compiled sidecar, when not beside the executable. */
export const FFF_MODULES_ENV = "DISRUPTIVE_FFF_MODULES";

/** How long the first scan may take before searches go on with what is indexed so far. */
export const FFF_SCAN_TIMEOUT_MS = 15_000;

/** Results under this share of the best score are noise (fff matches almost anything). */
const RELATIVE_SCORE_CUTOFF = 0.25;

/** True inside an executable made by `bun build --compile`. */
export function isCompiled(): boolean {
  return import.meta.path.includes("~BUN") || import.meta.path.includes("$bunfs");
}

/** Where the compiled sidecar looks for the fff `node_modules`, in order. */
export function fffModuleDirs(env: Record<string, string | undefined> = process.env): string[] {
  const exeDir = dirname(process.execPath);
  const fromEnv = env[FFF_MODULES_ENV];
  return [
    ...(fromEnv === undefined || fromEnv === "" ? [] : [fromEnv]),
    // Windows (and `tauri build --no-bundle`): resources sit beside the executables.
    join(exeDir, "node_modules"),
    // macOS: `Contents/MacOS/<sidecar>` and `Contents/Resources/node_modules`.
    join(exeDir, "..", "Resources", "node_modules"),
    // Linux packages: `/usr/bin/<sidecar>` and `/usr/lib/<product>/node_modules`.
    join(exeDir, "..", "lib", "disruptive", "node_modules"),
  ];
}

/**
 * Loads `@ff-labs/fff-node`. Throws when it (or its native library) is missing; the caller falls back
 * to the git engine.
 */
export function loadFff(env: Record<string, string | undefined> = process.env): FffModule {
  // The specifier is built at run time so the bundler never pulls fff into the executable.
  const specifier = ["@ff-labs", "fff-node"].join("/");
  let fff: FffModule;
  if (!isCompiled()) {
    fff = createRequire(import.meta.path)(specifier) as FffModule;
  } else {
    const base = fffModuleDirs(env).find((dir) => existsSync(join(dir, specifier, "dist", "index.cjs")));
    if (base === undefined) throw new Error("fff: node_modules not found beside the sidecar");
    const require = createRequire(join(base, "noop.js"));
    fff = require(join(base, specifier, "dist", "index.cjs")) as FffModule;
  }
  if (fff.findBinary() === null) throw new Error("fff: native library not found");
  return fff;
}

const toEntry = (item: MixedItem): WorkspaceEntry | undefined => {
  let path = item.item.relativePath.replaceAll("\\", "/");
  if (path.endsWith("/")) path = path.slice(0, -1);
  if (path === "") return undefined;
  return { path, kind: item.type === "directory" ? "dir" : "file" };
};

/** An fff index of `root`, watched. `ready` resolves when the first scan ends (or times out). */
export function createFffIndex(fff: FffModule, root: string): SearchIndex {
  const created = fff.FileFinder.create({
    basePath: root,
    disableMmapCache: true,
    disableContentIndexing: true,
    aiMode: false,
  });
  if (!created.ok) throw new Error(`fff: ${created.error}`);
  let finder: FileFinder | undefined = created.value;
  const ready = finder.waitForIndexReady(FFF_SCAN_TIMEOUT_MS).then(
    () => undefined,
    () => undefined,
  );
  return {
    engine: "fff",
    ready,
    search(query, limit) {
      if (finder === undefined) return [];
      const trimmed = query.trim();
      // One extra: the root folder itself may come in the empty search.
      const result = finder.mixedSearch(trimmed, { pageSize: limit + 1 });
      if (!result.ok) throw new Error(`fff: ${result.error}`);
      const best = result.value.scores[0]?.total ?? 0;
      const floor = trimmed === "" ? Number.NEGATIVE_INFINITY : best * RELATIVE_SCORE_CUTOFF;
      const entries: WorkspaceEntry[] = [];
      result.value.items.forEach((item, index) => {
        if ((result.value.scores[index]?.total ?? 0) < floor) return;
        const entry = toEntry(item);
        if (entry !== undefined) entries.push(entry);
      });
      return entries.slice(0, limit);
    },
    dispose() {
      finder?.destroy();
      finder = undefined;
    },
  };
}
