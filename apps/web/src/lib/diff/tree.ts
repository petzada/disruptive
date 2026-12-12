/**
 * The file list of the "Revisar" screen (spec m1/05): a tree collapsible by folder, built from the
 * flat list of `diff.get`. Folders come before files, both by name; a folder with a single folder
 * inside shows as one row (`src/checkout`). The diff on the right follows the same order.
 */
import type { DiffFile } from "@disruptive/contracts";

export type TreeRow =
  | {
      readonly kind: "folder";
      /** Full path of the folder (`src/checkout`). */
      readonly path: string;
      /** What the row shows (`src/checkout` when compressed). */
      readonly name: string;
      readonly depth: number;
      readonly collapsed: boolean;
      /** Number of files below it. */
      readonly count: number;
    }
  | { readonly kind: "file"; readonly path: string; readonly name: string; readonly depth: number };

interface Folder {
  readonly folders: Map<string, Folder>;
  readonly files: Map<string, DiffFile>;
}

const newFolder = (): Folder => ({ folders: new Map(), files: new Map() });

function build(files: ReadonlyArray<DiffFile>): Folder {
  const root = newFolder();
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts.pop() ?? file.path;
    let folder = root;
    for (const part of parts) {
      let next = folder.folders.get(part);
      if (next === undefined) {
        next = newFolder();
        folder.folders.set(part, next);
      }
      folder = next;
    }
    folder.files.set(name, file);
  }
  return root;
}

const byName = (a: string, b: string): number => {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left < right ? -1 : left > right ? 1 : 0;
};

function countFiles(folder: Folder): number {
  let total = folder.files.size;
  for (const child of folder.folders.values()) total += countFiles(child);
  return total;
}

/**
 * Visible rows: the children of a collapsed folder are left out. `collapsed` holds the paths of the
 * collapsed folders.
 */
export function treeRows(files: ReadonlyArray<DiffFile>, collapsed: ReadonlySet<string> = new Set()): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (folder: Folder, prefix: string, depth: number) => {
    for (const name of [...folder.folders.keys()].sort(byName)) {
      let child = folder.folders.get(name) as Folder;
      let label = name;
      let path = prefix === "" ? name : `${prefix}/${name}`;
      // Compress a chain of single folders: `src` › `checkout` becomes `src/checkout`.
      while (child.files.size === 0 && child.folders.size === 1) {
        const [only, next] = [...child.folders.entries()][0] as [string, Folder];
        label = `${label}/${only}`;
        path = `${path}/${only}`;
        child = next;
      }
      const isCollapsed = collapsed.has(path);
      rows.push({ kind: "folder", path, name: label, depth, collapsed: isCollapsed, count: countFiles(child) });
      if (!isCollapsed) walk(child, path, depth + 1);
    }
    for (const name of [...folder.files.keys()].sort(byName)) {
      const file = folder.files.get(name) as DiffFile;
      rows.push({ kind: "file", path: file.path, name, depth });
    }
  };
  walk(build(files), "", 0);
  return rows;
}

/** Every file in tree order (collapsed folders included): the order of the diff on the right. */
export function treeOrder(files: ReadonlyArray<DiffFile>): DiffFile[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  return treeRows(files)
    .filter((row) => row.kind === "file")
    .map((row) => byPath.get(row.path) as DiffFile);
}

/** The file `step` places after `current` in `order` (clamped to the ends); the first when there is none. */
export function stepFile(order: ReadonlyArray<string>, current: string | undefined, step: number): string | undefined {
  if (order.length === 0) return undefined;
  const index = current === undefined ? -1 : order.indexOf(current);
  if (index === -1) return step < 0 ? order[order.length - 1] : order[0];
  return order[Math.min(order.length - 1, Math.max(0, index + step))];
}
