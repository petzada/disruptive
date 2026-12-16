// Only data keys from a normal checkout. Includes, rewrites, helpers, drivers and
// transport overrides in either local or worktree config fail closed.
const safeKey =
  /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|longpaths)|user\.(?:name|email)|branch\..+\.(?:remote|merge)|remote\.origin\.fetch|extensions\.objectformat)$/;

export function safeCheckout(listing: string, remote: string): boolean {
  let origin = false;
  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    const split = entry.indexOf("\n");
    if (split < 0) return false;
    const key = entry.slice(0, split);
    if (key === "remote.origin.url") {
      if (origin || entry.slice(split + 1) !== remote) return false;
      origin = true;
    } else if (!safeKey.test(key)) return false;
  }
  return origin;
}

export function guardArgs(base: URL) {
  return [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "safe.bareRepository=explicit",
    "-c",
    "protocol.allow=never",
    "-c",
    `protocol.${base.protocol.slice(0, -1)}.allow=always`,
    "-c",
    "http.followRedirects=false",
    "-c",
    "http.proxy=",
    "-c",
    `url.${base.href}.insteadOf=https://github.com/`,
    "-c",
    "credential.helper=",
  ];
}
