/**
 * What the Files tab needs from the server (`files.*`, plus the list of `diff.get` for the M/A marks
 * of the tree). `adeFilesApi` binds it to the ade client; tests pass a fake.
 */
import type { DiffFile, FileContent, FileEncoding, FilesTreeResult, WorkspaceEntry } from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";

export interface FilesApi {
  readonly tree: (payload: { threadId: string; dir: string; showIgnored: boolean }) => Promise<FilesTreeResult>;
  readonly read: (payload: { threadId: string; path: string }) => Promise<FileContent>;
  readonly write: (payload: {
    threadId: string;
    path: string;
    content: string;
    encoding?: FileEncoding;
    expectedMtime?: number;
  }) => Promise<{ readonly size: number; readonly mtime: number }>;
  /** Files the thread changed (no patches). */
  readonly changed: (threadId: string) => Promise<ReadonlyArray<DiffFile>>;
  /** `workspace.searchFiles` in the thread's worktree (the whole tree, `.gitignore` respected; best first). */
  readonly search: (payload: { threadId: string; query: string }) => Promise<ReadonlyArray<WorkspaceEntry>>;
}

export function adeFilesApi(client: Pick<AdeClient, "run">): FilesApi {
  return {
    tree: (payload) => client.run((rpc) => rpc["files.tree"](payload)),
    read: (payload) => client.run((rpc) => rpc["files.read"](payload)),
    write: (payload) => client.run((rpc) => rpc["files.write"](payload)),
    changed: async (threadId) => (await client.run((rpc) => rpc["diff.get"]({ threadId }))).files,
    search: (payload) => client.run((rpc) => rpc["workspace.searchFiles"](payload)),
  };
}

/** The `_tag` of a typed RPC error, if it is one. */
export const errorTag = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && typeof (error as { _tag?: unknown })._tag === "string"
    ? (error as { _tag: string })._tag
    : undefined;
