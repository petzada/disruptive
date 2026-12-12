/**
 * What `project.clone` was asked to clone: `owner/name` on GitHub, or a clone URL.
 *
 * GitHub (`owner/name`, `https://github.com/owner/name[.git]`, `git@github.com:owner/name.git`) is
 * always cloned over https with the token in the environment of git. Any other `https://`, `ssh://`,
 * `git@host:path` or `file://` URL is cloned as is, without the token; a login inside an https URL is
 * dropped so it never reaches `.git/config`. Anything else (`ext::`, options, relative paths) is refused.
 */
import { withoutRemoteUrlCredentials } from "./paths.ts";

export interface CloneTarget {
  /** Folder name of the clone (last segment, without `.git`). */
  readonly name: string;
  /** `owner/name` when the repository is on GitHub. */
  readonly github?: string;
  /** URL for a repository outside GitHub. */
  readonly url?: string;
}

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const NAME = "[A-Za-z0-9._-]{1,100}";
const SHORTHAND = new RegExp(`^(${OWNER})/(${NAME})$`);
const GITHUB_HTTPS = new RegExp(`^https?://(?:www\\.)?github\\.com/(${OWNER})/(${NAME}?)/*$`, "i");
const GITHUB_SSH = new RegExp(`^(?:ssh://)?git@github\\.com[:/](${OWNER})/(${NAME})/*$`, "i");
const SCP_LIKE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!\/\/)[^\s]+$/;
const URL_SCHEMES = /^(https?|ssh|git\+ssh|ssh\+git|file):\/\//i;
const VALID_NAME = new RegExp(`^${NAME}$`);

const stripGit = (name: string) => name.replace(/\.git$/i, "");

const validName = (name: string) => VALID_NAME.test(name) && name !== "." && name !== "..";

/** Last path segment of a URL or scp-like address, without `.git` and trailing slashes. */
function lastSegment(address: string): string {
  const path = address.replace(/[?#].*$/, "").replace(/[/\\]+$/, "");
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf(":"), path.lastIndexOf("\\"));
  return stripGit(path.slice(cut + 1));
}

/** The target of `input`, or `undefined` when it is not something `project.clone` accepts. */
export function parseCloneTarget(input: string): CloneTarget | undefined {
  const text = input.trim();
  if (text === "" || text.startsWith("-") || /\s/.test(text)) return undefined;

  const github = SHORTHAND.exec(text) ?? GITHUB_HTTPS.exec(text) ?? GITHUB_SSH.exec(text);
  if (github) {
    const owner = github[1] ?? "";
    const name = stripGit(github[2] ?? "");
    return validName(name) ? { name, github: `${owner}/${name}` } : undefined;
  }

  if (URL_SCHEMES.test(text)) {
    const url = withoutRemoteUrlCredentials(text);
    const name = lastSegment(url);
    return validName(name) ? { name, url } : undefined;
  }
  if (SCP_LIKE.test(text)) {
    const name = lastSegment(text);
    return validName(name) ? { name, url: text } : undefined;
  }
  return undefined;
}

/** git's stderr on an unreachable remote (no network, DNS, proxy, host down). */
const NETWORK_FAILURE =
  /could not resolve host|could not resolve hostname|failed to connect|couldn't connect to server|connection timed out|operation timed out|network is unreachable|connection refused|temporary failure in name resolution|no route to host|ssl_connect/i;

export function isNetworkFailure(stderr: string): boolean {
  return NETWORK_FAILURE.test(stderr);
}
