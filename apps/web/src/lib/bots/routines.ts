import {
  decodeRoutine,
  decodeRoutineCreateRequest,
  decodeRoutineDecisionRequest,
  decodeRoutineList,
  decodeRoutinePatchRequest,
  decodeRoutineProposal,
  decodeRoutineProposalList,
  decodeRoutineRunList,
  type Routine,
  type RoutineCreateRequest,
  type RoutineDraft,
  type RoutineProposal,
} from "@disruptive/contracts";
import type { BotsApiRequest } from "./native.ts";

export const tabs = ["all", "failed", "paused", "history"] as const;
export type Tab = (typeof tabs)[number];
export function filtered(items: readonly Routine[], tab: Tab) {
  return items.filter((r) =>
    tab === "failed" ? r.lastRunStatus === "failed" : tab === "paused" ? r.state === "paused" : true,
  );
}
export function tabKey(tab: Tab, key: string) {
  const i = tabs.indexOf(tab);
  return key === "Home"
    ? tabs[0]
    : key === "End"
      ? tabs.at(-1)
      : key === "ArrowRight"
        ? tabs[(i + 1) % tabs.length]
        : key === "ArrowLeft"
          ? tabs.at(i - 1)
          : undefined;
}
export const tools = ["git.merge_pr", "deploy.trigger", "git.delete_branch", "email.send", "whatsapp.send"];
/** Rótulo legível de cada ação pré-aprovável; uma ferramenta desconhecida cai no identificador bruto. */
export const toolLabels = {
  "git.merge_pr": "toolMerge",
  "deploy.trigger": "toolDeploy",
  "git.delete_branch": "toolDeleteBranch",
  "email.send": "toolEmail",
  "whatsapp.send": "toolWhatsapp",
} as const;
export function toolLabel(tool: string): (typeof toolLabels)[keyof typeof toolLabels] | undefined {
  return Object.hasOwn(toolLabels, tool) ? toolLabels[tool as keyof typeof toolLabels] : undefined;
}
const repo = /^(?!.*\.\.)(?!\.\/)(?!.*\/\.$)(?!.*\.git$)[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
export function validCron(expression: string, timezone: string) {
  if (!timezone || /^[+-]/.test(timezone) || expression.length > 160) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    return false;
  }
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const fields: number[][] = [];
  for (const [i, max] of [59, 23, 31, 12, 7].entries()) {
    const min = i === 2 || i === 3 ? 1 : 0;
    const values = new Set<number>();
    for (const part of (parts[i] ?? "").split(",")) {
      const m = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(part);
      if (!m || (m[1] === "*" && m[2])) return false;
      const start = m[1] === "*" ? min : Number(m[1]);
      const end = m[2] ? Number(m[2]) : m[1] === "*" || m[3] ? max : start;
      const step = Number(m[3] ?? 1);
      if (start < min || end > max || start > end || step < 1) return false;
      for (let n = start; n <= end; n += step) values.add(n);
    }
    fields.push([...values].sort((a, b) => a - b));
  }
  const [minutes = [], hours = [], days = [], months = []] = fields;
  if (
    parts[4] === "*" &&
    !months.some((month) => days.some((day) => day <= new Date(Date.UTC(2000, month, 0)).getUTCDate()))
  )
    return false;
  const times = hours.flatMap((h) => minutes.map((m) => h * 60 + m));
  return times.every((t, i) => t - (times[i - 1] ?? (times.at(-1) ?? 0) - 1440) >= 5);
}
export function invalid(d: RoutineDraft): "invalid" | "badCron" | "badGithub" | "badTarget" | undefined {
  const c = d.triggerConfig;
  if (!d.name.trim() || !d.prompt.trim() || d.triggerKind === "email") return "invalid";
  if (d.triggerKind === "cron" && !validCron(String(c.expression), String(c.timezone))) return "badCron";
  if (
    d.triggerKind === "github" &&
    (!repo.test(String(c.repo)) ||
      !Array.isArray(c.events) ||
      !c.events.length ||
      c.events.length > 50 ||
      !c.events.every((e) => /^[a-z_]{1,64}$/.test(e)))
  )
    return "badGithub";
  const seen = new Set<string>();
  for (const { tool, targetPattern: t } of d.preapprovals) {
    if (
      !tools.includes(tool) ||
      !t ||
      t.length > 256 ||
      seen.has(`${tool} ${t}`) ||
      (tool.endsWith(".send") ? /[\s,;*?]/.test(t) : !repo.test(t))
    )
      return "badTarget";
    seen.add(`${tool} ${t}`);
  }
}
export function edits(d: RoutineDraft) {
  const { hookId: _, ...triggerConfig } = d.triggerConfig;
  return { name: d.name, prompt: d.prompt, triggerConfig, preapprovals: d.preapprovals };
}
export function hookUrl(origin: string, r: Routine) {
  const hook = r.triggerConfig.hookId;
  if (!origin || typeof hook !== "string" || !/^[-\w]+$/.test(hook)) return "";
  let host: string;
  try {
    const url = new URL(origin);
    // O Funnel só publica HTTPS; sem origem HTTPS da VPS não há URL pública para mostrar.
    if (url.protocol !== "https:") return "";
    host = url.hostname;
  } catch {
    return "";
  }
  return `https://${host}:8443/webhooks/${r.triggerKind === "github" ? "github" : "routines"}/${hook}`;
}
// O valor só fica na função de cópia, fora do estado persistido e da árvore de elementos.
function copyOnce(raw: unknown) {
  let value = (raw as { secret?: unknown } | null)?.secret;
  if (typeof value !== "string" || !value) return;
  return async () => {
    if (typeof value !== "string") return;
    await navigator.clipboard.writeText(value);
    value = undefined;
  };
}
export type CopySecret = () => Promise<void>;
export function routineApi(
  call: <T>(req: BotsApiRequest, decode: (raw: unknown) => T) => Promise<T>,
  key: () => string,
) {
  async function pages<T>(path: string, decode: (raw: unknown) => { items: readonly T[]; nextCursor: string | null }) {
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const suffix: string = cursor ? `${path.includes("?") ? "&" : "?"}after=${encodeURIComponent(cursor)}` : "";
      const page = await call({ method: "GET", path: path + suffix }, decode);
      items.push(...page.items);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("cursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return items;
  }
  const route = (id: string) => `/routines/${encodeURIComponent(id)}`;
  return {
    list: () => pages("/routines", decodeRoutineList),
    runs: (id: string, after?: string) =>
      call(
        { method: "GET", path: `${route(id)}/runs${after ? `?after=${encodeURIComponent(after)}` : ""}` },
        decodeRoutineRunList,
      ),
    /** Pendentes do bot (Decisões). Com `history`, também as decididas de um projeto, para a DM (#362). */
    proposals: (bot: string, history?: { readonly projectId: string }) =>
      pages(
        history
          ? `/routine-proposals?botId=${encodeURIComponent(bot)}&projectId=${encodeURIComponent(history.projectId)}`
          : `/routine-proposals?state=pending&botId=${encodeURIComponent(bot)}`,
        decodeRoutineProposalList,
      ),
    create: (input: RoutineCreateRequest, idempotencyKey = key()) =>
      call({ method: "POST", path: "/routines", body: decodeRoutineCreateRequest(input), idempotencyKey }, (raw) => ({
        routine: decodeRoutine(raw),
        copy: copyOnce(raw),
      })),
    patch: (r: Routine, changes: Omit<ReturnType<typeof decodeRoutinePatchRequest>, "version">) =>
      call(
        {
          method: "PATCH",
          path: route(r.id),
          body: decodeRoutinePatchRequest({ ...changes, version: r.version }),
          idempotencyKey: key(),
        },
        decodeRoutine,
      ),
    remove: (id: string) => call({ method: "DELETE", path: route(id), idempotencyKey: key() }, () => undefined),
    run: (id: string, idempotencyKey = key()) =>
      call({ method: "POST", path: `${route(id)}/run`, idempotencyKey }, () => undefined),
    rotate: (id: string, idempotencyKey = key()) =>
      call({ method: "POST", path: `${route(id)}/rotate-webhook-secret`, idempotencyKey }, copyOnce),
    decide: (p: RoutineProposal, decision: "accept" | "reject", idempotencyKey: string, draft?: RoutineDraft) =>
      call(
        {
          method: "POST",
          path: `/routine-proposals/${encodeURIComponent(p.id)}/decision`,
          idempotencyKey,
          body: decodeRoutineDecisionRequest({
            version: p.version,
            decision,
            ...(draft && decision === "accept" ? { overrides: edits(draft) } : {}),
          }),
        },
        (raw) => ({
          proposal: decodeRoutineProposal(raw),
          routine: decision === "accept" ? decodeRoutine((raw as { routine: unknown }).routine) : undefined,
          copy: copyOnce(raw),
        }),
      ),
  };
}
