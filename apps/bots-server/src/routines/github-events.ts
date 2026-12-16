const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown) => (typeof v === "string" ? v : "");

export function matchesGitHub(config: Record<string, unknown>, event: string | null, body: unknown) {
  const payload = obj(body);
  const repo = str(obj(payload.repository).full_name).toLowerCase();
  if (!repo || repo !== config.repo || !event || !Array.isArray(config.events) || !config.events.includes(event))
    return false;
  if (!config.branchFilter) return true;
  const branch = event.startsWith("pull_request")
    ? str(obj(obj(payload.pull_request).head).ref)
    : str(payload.ref).replace(/^refs\/heads\//, "") || str(obj(payload.workflow_run).head_branch);
  return branch === config.branchFilter;
}
