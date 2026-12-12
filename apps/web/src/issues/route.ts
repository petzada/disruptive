/**
 * `/new/<projeto>?issue=<n>`: the new-thread page fetches issue `n` (`github.getIssue`) and fills the
 * composer with its message. In the URL, so a reload keeps it and nothing global holds the draft.
 */

export function newThreadPath(projectId: string, issueNumber?: number): string {
  const base = `/new/${encodeURIComponent(projectId)}`;
  return issueNumber === undefined ? base : `${base}?issue=${issueNumber}`;
}

/** The `issue` search parameter as a positive integer, else `undefined`. */
export function issueParam(value: string | ReadonlyArray<string> | undefined): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) return undefined;
  const number = Number(raw);
  return number > 0 ? number : undefined;
}
