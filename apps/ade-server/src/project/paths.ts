/**
 * Path and remote-URL helpers for projects.
 *
 * `pathKey` follows T3 Code's `normalizeProjectPathForComparison` (packages/shared/src/path.ts) and
 * `withoutRemoteUrlCredentials` is ported from T3 Code's packages/shared/src/cloneUrl.ts.
 */
import { posix, win32 } from "node:path";

/** Absolute path without trailing separators (but keeps `C:\` and `/`). */
export function absolutePath(input: string, platform: NodeJS.Platform = process.platform): string {
  const path = platform === "win32" ? win32 : posix;
  const resolved = path.resolve(input);
  const root = path.parse(resolved).root;
  let end = resolved.length;
  while (end > root.length && (resolved[end - 1] === "/" || resolved[end - 1] === "\\")) end--;
  return resolved.slice(0, end);
}

/**
 * Key that identifies a folder: on Windows paths are case-insensitive and `/` equals `\`, so
 * `c:/Dev/App/` and `C:\dev\app` have the same key. Elsewhere the absolute path is the key.
 */
export function pathKey(input: string, platform: NodeJS.Platform = process.platform): string {
  const absolute = absolutePath(input, platform);
  return platform === "win32" ? absolute.replaceAll("/", "\\").toLowerCase() : absolute;
}

/** Name of the folder (last path segment), used as the default project name. */
export function folderName(input: string, platform: NodeJS.Platform = process.platform): string {
  const absolute = absolutePath(input, platform);
  const name = (platform === "win32" ? win32 : posix).basename(absolute);
  return name.length > 0 ? name : absolute;
}

/** Removes the login (user and token) from an http(s) remote URL; SSH URLs keep the user only. */
export function withoutRemoteUrlCredentials(url: string): string {
  const trimmed = url.trim();
  const helper = /^([a-z][a-z0-9+.-]*::)([\s\S]*)$/i.exec(trimmed);
  if (helper) return (helper[1] ?? "") + withoutRemoteUrlCredentials(helper[2] ?? "");
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)([\s\S]*)$/i.exec(trimmed);
  if (!parts) return trimmed;
  const [, scheme = "", authority = "", rest = ""] = parts;
  // Userinfo may contain `@`; the last `@` before the first slash separates the host.
  const at = authority.lastIndexOf("@");
  const login = at === -1 ? undefined : authority.slice(0, at);
  const address = authority.slice(at + 1) + rest;
  const ssh = scheme === "ssh://" || scheme === "git+ssh://" || scheme === "ssh+git://";
  if (!ssh) return `${scheme}${address.replace(/\?[^#]*/, "")}`;
  const user = login?.split(":", 1)[0] ?? "";
  return `${scheme}${user ? `${user}@` : ""}${address}`;
}
