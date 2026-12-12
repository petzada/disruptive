/**
 * Where an activated terminal link goes (spec m1/06 §Terminal): URLs to the system browser, and
 * `path:line` to the Files tab. File links go through an extension point: the Files tab registers
 * the handler (`lib/files/hub.ts`, 1.6.3); until it does, they are not clickable.
 */
import { parseTerminalLink, type TerminalLinkTarget } from "./links.ts";

export interface FileLinkRequest {
  /** Absolute when the terminal printed a relative path (resolved against the terminal's `cwd`). */
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
}

export type FileLinkHandler = (request: FileLinkRequest) => void;

let fileLinkHandler: FileLinkHandler | undefined;

/** The Files tab registers here to open `path:line` links. Returns the unregister. */
export function setFileLinkHandler(handler: FileLinkHandler): () => void {
  fileLinkHandler = handler;
  return () => {
    if (fileLinkHandler === handler) fileLinkHandler = undefined;
  };
}

export function hasFileLinkHandler(): boolean {
  return fileLinkHandler !== undefined;
}

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

/** `path` against `cwd`, with the separator `cwd` uses. `~` and absolute paths are left alone. */
export function resolveTerminalPath(cwd: string, path: string): string {
  if (ABSOLUTE.test(path) || path.startsWith("~")) return path;
  const separator = cwd.includes("\\") ? "\\" : "/";
  const parts = cwd.split(/[\\/]/);
  if (parts.at(-1) === "") parts.pop();
  for (const segment of path.split(/[\\/]/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 1) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.join(separator);
}

/**
 * Opens a URL outside the app. The desktop shell has no opener plugin yet, so this is
 * `window.open` (in the Tauri WebView2 it opens a new window; the opener comes with the desktop).
 */
export function openExternal(url: string): void {
  window.open(url, "_blank", "noopener,noreferrer");
}

/** Whether a link can be clicked now: URLs always, files once the Files tab listens. */
export function canActivateTerminalLink(text: string): boolean {
  return parseTerminalLink(text).kind === "url" || hasFileLinkHandler();
}

/** Acts on an activated link of a terminal running in `cwd`. */
export function activateTerminalLink(text: string, cwd: string): TerminalLinkTarget {
  const target = parseTerminalLink(text);
  if (target.kind === "url") {
    openExternal(target.url);
  } else {
    fileLinkHandler?.({
      path: resolveTerminalPath(cwd, target.path),
      ...(target.line === undefined ? {} : { line: target.line }),
      ...(target.column === undefined ? {} : { column: target.column }),
    });
  }
  return target;
}
