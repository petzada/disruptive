/**
 * Keyboard of the project tree (WAI-ARIA tree pattern, roving tabindex), as a pure function: given
 * the visible rows, the focused one and a key, what should happen. The component applies it.
 */

export type RowKind = "project" | "thread" | "more";

export interface TreeRow {
  /** `p:<projectId>`, `t:<threadId>` or `m:<projectId>`. */
  readonly id: string;
  readonly kind: RowKind;
  readonly projectId: string;
  /** Projects only: the threads are showing. */
  readonly expanded?: boolean;
}

export type TreeAction =
  | { readonly type: "focus"; readonly id: string }
  /** Enter: a thread opens, "ver mais" shows all, a project expands or collapses. */
  | { readonly type: "activate"; readonly id: string }
  | { readonly type: "expand"; readonly projectId: string }
  | { readonly type: "collapse"; readonly projectId: string }
  | { readonly type: "rename"; readonly id: string }
  | { readonly type: "menu"; readonly projectId: string };

export interface TreeKey {
  readonly key: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}

export const projectRowId = (projectId: string): string => `p:${projectId}`;
export const threadRowId = (threadId: string): string => `t:${threadId}`;
export const moreRowId = (projectId: string): string => `m:${projectId}`;

/** The action for `key` on the row `currentId`, or `undefined` when the tree does not handle it. */
export function treeKeyAction(
  rows: ReadonlyArray<TreeRow>,
  currentId: string | undefined,
  key: TreeKey,
): TreeAction | undefined {
  if (rows.length === 0 || key.ctrlKey === true || key.altKey === true || key.metaKey === true) return undefined;
  const index = rows.findIndex((row) => row.id === currentId);
  const current = rows[index];
  const first = rows[0];
  const last = rows[rows.length - 1];
  const focus = (row: TreeRow | undefined): TreeAction | undefined =>
    row === undefined ? undefined : { type: "focus", id: row.id };

  switch (key.key) {
    case "ArrowDown":
      return focus(current === undefined ? first : rows[index + 1]);
    case "ArrowUp":
      return focus(current === undefined ? last : rows[index - 1]);
    case "Home":
      return focus(first);
    case "End":
      return focus(last);
  }
  if (current === undefined) return undefined;

  switch (key.key) {
    case "ArrowRight": {
      if (current.kind !== "project") return undefined;
      if (current.expanded !== true) return { type: "expand", projectId: current.projectId };
      const child = rows[index + 1];
      return child !== undefined && child.kind !== "project" && child.projectId === current.projectId
        ? focus(child)
        : undefined;
    }
    case "ArrowLeft": {
      if (current.kind === "project") {
        return current.expanded === true ? { type: "collapse", projectId: current.projectId } : undefined;
      }
      return focus(rows.find((row) => row.kind === "project" && row.projectId === current.projectId));
    }
    case "Enter":
    case " ":
      return { type: "activate", id: current.id };
    case "F2":
      return current.kind === "more" ? undefined : { type: "rename", id: current.id };
    case "F10":
      return key.shiftKey === true && current.kind === "project"
        ? { type: "menu", projectId: current.projectId }
        : undefined;
    case "ContextMenu":
      return current.kind === "project" ? { type: "menu", projectId: current.projectId } : undefined;
    default:
      return undefined;
  }
}
