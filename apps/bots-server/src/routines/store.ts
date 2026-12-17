import { randomBytes } from "node:crypto";
import type {
  Routine,
  RoutineCreateRequest,
  RoutineDraft,
  RoutineProposal,
} from "../../../../packages/contracts/src/bots/routines.ts";
import type { SqlExecutor } from "../db/client.ts";
import type { DeviceAuth } from "../devices/store.ts";
import { normalizeAddress } from "../mail/args.ts";
import { checkMailTrigger } from "../mail/trigger.ts";
import { fieldPath, type InvalidArgsDetail } from "../tools/arg-errors.ts";
import type { VaultSocket } from "../vault/client.ts";
import { changeSecret } from "../vault/store.ts";
import { repoPattern, repoTools, sendTools } from "./preapprovals.ts";

export class RoutineError extends Error {
  constructor(
    readonly code: "invalid_input" | "conflict" | "not_found" | "unavailable" = "invalid_input",
    /** Campo que falhou, para a resposta da ferramenta ao modelo (#362). A API HTTP usa só `code`. */
    readonly detail?: InvalidArgsDetail,
  ) {
    super(code);
  }
}

/** O que cada campo de uma rotina aceita, no texto mostrado ao modelo (inputSchema e erro de argumento; #362). */
export const ROUTINE_EXPECTED = {
  cron: '{"expression": "<cron de 5 campos>", "timezone": "<fuso IANA>"}, ex.: {"expression": "0 9 * * *", "timezone": "America/Sao_Paulo"}',
  expression:
    'cron de 5 campos (minuto hora dia mês dia-da-semana), ex.: "0 9 * * *" para todo dia às 9h, com no mínimo 5 minutos entre disparos',
  timezone: 'fuso IANA, ex.: "America/Sao_Paulo"',
  github:
    '{"repo": "dono/nome" de um repositório do projeto, "events": ["push", "pull_request", ...], "branchFilter"?: "main"}',
  webhook: "{} (objeto vazio: a URL e o segredo são gerados ao aceitar)",
  email:
    '{"accountId": "<id da conta de e-mail do projeto>", "folder"?: "INBOX", "filter"?: {"from"?: ["a@b.com"], "subject"?: "texto", "text"?: "texto"}}',
  emailAccount: "conta de e-mail do projeto, ativa e com leitura liberada para este bot",
  tool: "uma de git.merge_pr, git.delete_branch, deploy.trigger, email.send ou whatsapp.send (o nome com sublinhado, como email_send, também vale). As demais ferramentas não precisam de pré-aprovação: deixe preapprovals vazio",
  target:
    'destino fixo: "dono/nome" de um repositório do projeto para git.* e deploy.trigger, um endereço de e-mail exato para email.send, o id da conversa para whatsapp.send',
  duplicate: "cada par ferramenta e destino só uma vez",
  repo: "repositório ligado ao projeto, no formato dono/nome",
} as const;

const invalid = (field: string, expected: string, problem: InvalidArgsDetail["problem"] = "invalid") =>
  new RoutineError("invalid_input", { field, problem, expected });

/** Primeira chave de `config` fora de `keys`, como erro de campo não aceito. */
function onlyKeys(config: Readonly<Record<string, unknown>>, keys: readonly string[], expected: string) {
  const extra = Object.keys(config).find((k) => !keys.includes(k));
  if (extra !== undefined) throw invalid(fieldPath(["triggerConfig", extra]), expected, "unexpected");
}
export const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

// Cinco campos numéricos. Calcula o primeiro disparo no fuso da rotina sem mudar o TZ do processo.
function field(raw: string, min: number, max: number) {
  const values = new Set<number>();
  for (const segment of raw.split(",")) {
    const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(segment);
    if (!match || (match[1] === "*" && match[2])) throw new RoutineError();
    const from = match[1] === "*" ? min : Number(match[1]);
    const to = match[2] ? Number(match[2]) : match[1] === "*" || match[3] ? max : from;
    const step = Number(match[3] ?? 1);
    if (from < min || to > max || from > to || step < 1) throw new RoutineError();
    for (let n = from; n <= to; n += step) values.add(n);
  }
  return values;
}

export function nextCron(expression: string, timezone: string, now = new Date()) {
  const [m, h, d, mo, w, ...extra] = expression.trim().split(/\s+/);
  if (!m || !h || !d || !mo || !w || extra.length || expression.length > 160 || !timezone || /^[+-]/.test(timezone))
    throw new RoutineError();
  const minutes = [...field(m, 0, 59)].sort((a, b) => a - b);
  const hours = field(h, 0, 23),
    days = field(d, 1, 31),
    months = field(mo, 1, 12),
    weekdays = field(w, 0, 7);
  const times = [...hours].sort((a, b) => a - b).flatMap((hour) => minutes.map((min) => hour * 60 + min));
  if (times.some((t, i) => t - (times[i - 1] ?? (times.at(-1) ?? 0) - 1440) < 5)) throw new RoutineError();
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new RoutineError();
  }
  const start = Math.floor(now.getTime() / 60000) + 1;
  for (let t = start; t < start + 8 * 366 * 1440; ) {
    const date = new Date(t * 60000);
    const [day, month, year, hour, minute] = fmt.format(date).match(/\d+/g)?.map(Number) ?? [];
    if (!day || !month || !year || hour === undefined || minute === undefined) throw new RoutineError();
    const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const week = weekdays.has(dow) || (dow === 0 && weekdays.has(7));
    const matches = d === "*" || w === "*" ? days.has(day) && week : days.has(day) || week;
    if (months.has(month) && matches && hours.has(hour)) {
      const next = minutes.find((n) => n >= minute);
      if (next === minute) return date.toISOString();
      if (next !== undefined) {
        t += next - minute;
        continue;
      }
    }
    t += 60 - minute;
  }
  throw new RoutineError();
}

/**
 * Confere uma rotina antes de gravar. `botId` é o bot da rotina: o gatilho `email` (#287) exige a conta do projeto
 * `ok` e `canRead` desse bot nela (senão 503 `unavailable`).
 */
export async function validateDraft(tx: SqlExecutor, ws: string, project: string, draft: RoutineDraft, botId?: string) {
  const { triggerKind: kind, triggerConfig: c, preapprovals } = draft;
  const E = ROUTINE_EXPECTED;
  if (kind === "email") {
    const checked = await checkMailTrigger(tx, { workspaceId: ws, projectId: project, botId }, c);
    if (checked === "invalid") throw invalid("triggerConfig", E.email);
    if (checked === "unavailable")
      throw new RoutineError("unavailable", {
        field: "triggerConfig.accountId",
        problem: "invalid",
        expected: E.emailAccount,
      });
  }
  // Repositório → campo que o pediu, para dizer qual falhou se ele não for do projeto.
  const repos = new Map<string, string>();
  const rules = new Set<string>();
  for (const [i, { tool, targetPattern: target }] of preapprovals.entries()) {
    const at = `preapprovals[${i}]`;
    if (!repoTools.has(tool) && !sendTools.has(tool)) throw invalid(`${at}.tool`, E.tool);
    if (!target) throw invalid(`${at}.targetPattern`, E.target, "missing");
    if (rules.has(`${tool} ${target}`)) throw invalid(at, E.duplicate);
    rules.add(`${tool} ${target}`);
    if (repoTools.has(tool)) {
      if (!repoPattern.test(target)) throw invalid(`${at}.targetPattern`, E.target);
      if (!repos.has(target)) repos.set(target, `${at}.targetPattern`);
    } else if (
      /[\s,;*]/.test(target) ||
      // E-mail (#287): o alvo é um endereço exato, já normalizado (o mesmo que `fixedTarget` devolve).
      (tool === "email.send" && normalizeAddress(target) !== target)
    )
      throw invalid(`${at}.targetPattern`, E.target);
  }
  if (kind === "github") {
    onlyKeys(c, ["repo", "events", "branchFilter"], E.github);
    if (typeof c.repo !== "string" || !repoPattern.test(c.repo))
      throw invalid("triggerConfig.repo", E.github, c.repo === undefined ? "missing" : "invalid");
    if (
      !Array.isArray(c.events) ||
      !c.events.length ||
      c.events.length > 50 ||
      !c.events.every((e) => typeof e === "string" && /^[a-z_]{1,64}$/.test(e))
    )
      throw invalid("triggerConfig.events", E.github, c.events === undefined ? "missing" : "invalid");
    if (
      c.branchFilter !== undefined &&
      (typeof c.branchFilter !== "string" ||
        !c.branchFilter.trim() ||
        c.branchFilter.length > 256 ||
        c.branchFilter.includes("\0"))
    )
      throw invalid("triggerConfig.branchFilter", E.github);
    repos.set(c.repo, "triggerConfig.repo");
  }
  if (repos.size) {
    const rows = await tx.query<{ repo: string }>(
      "SELECT repo FROM project_repo WHERE workspace_id=$1 AND project_id=$2 AND repo IN (SELECT jsonb_array_elements_text($3::text::jsonb)) FOR SHARE",
      [ws, project, JSON.stringify([...repos.keys()])],
    );
    const found = new Set(rows.map((r) => r.repo));
    for (const [repo, field] of repos) if (!found.has(repo)) throw invalid(field, E.repo);
  }
  if (kind === "cron") {
    onlyKeys(c, ["expression", "timezone"], E.cron);
    if (typeof c.expression !== "string")
      throw invalid("triggerConfig.expression", E.cron, c.expression === undefined ? "missing" : "invalid");
    if (typeof c.timezone !== "string" || !validTimezone(c.timezone))
      throw invalid("triggerConfig.timezone", E.timezone, c.timezone === undefined ? "missing" : "invalid");
    try {
      return nextCron(c.expression, c.timezone);
    } catch {
      throw invalid("triggerConfig.expression", E.expression);
    }
  }
  if (kind === "webhook") onlyKeys(c, [], E.webhook);
  return null;
}

function validTimezone(timezone: string) {
  if (!timezone || /^[+-]/.test(timezone)) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

const linked = ` JOIN bot_project bp ON bp.workspace_id=r.workspace_id AND bp.bot_id=r.bot_id AND bp.project_id=r.project_id AND bp.removed_at IS NULL`;
const routineJson = `jsonb_strip_nulls(jsonb_build_object('id',r.id,'botId',r.bot_id,'projectId',r.project_id,'conversationId',r.conversation_id,
'name',r.name,'prompt',r.prompt,'triggerKind',r.trigger_kind,'triggerConfig',r.trigger_config-'secretId',
'state',r.state,'version',r.version,'updatedAt',r.updated_at,'nextRunAt',r.next_run_at,'lastRunAt',r.last_run_at,'lastRunStatus',r.last_run_status,
'preapprovals',coalesce((SELECT jsonb_agg(jsonb_build_object('tool',a.tool,'targetPattern',a.target_pattern) ORDER BY a.tool,a.target_pattern)
 FROM routine_preapproval a WHERE a.workspace_id=r.workspace_id AND a.routine_id=r.id),'[]'::jsonb)))`;
const proposalJson = `jsonb_strip_nulls(jsonb_build_object('id',r.id,'botId',r.bot_id,'projectId',r.project_id,'conversationId',r.conversation_id,
'runId',r.run_id,'draft',r.draft,'state',r.state,'version',r.version,'createdAt',r.created_at,'decidedAt',r.decided_at,'routineId',r.routine_id))`;
const runJson = `jsonb_strip_nulls(jsonb_build_object('id',u.id,'routineId',u.routine_id,'runId',u.run_id,'triggerSource',u.trigger_source,
'status',u.status,'startedAt',u.started_at,'finishedAt',u.finished_at,'errorCode',u.error_code))`;

export async function getRoutine(tx: SqlExecutor, ws: string, id: string, lock = false) {
  const [row] = await tx.query<{ item: Routine }>(
    `SELECT ${routineJson} AS item FROM routine r ${linked} WHERE r.workspace_id=$1 AND r.id=$2 ${lock ? "FOR UPDATE" : ""}`,
    [ws, id],
  );
  if (!row) throw new RoutineError("not_found");
  return row.item;
}
export async function getProposal(tx: SqlExecutor, ws: string, id: string) {
  const [row] = await tx.query<{ item: RoutineProposal }>(
    `SELECT ${proposalJson} AS item FROM routine_proposal r ${linked} WHERE r.workspace_id=$1 AND r.id=$2 FOR UPDATE`,
    [ws, id],
  );
  if (!row) throw new RoutineError("not_found");
  return row.item;
}

export async function list(
  tx: SqlExecutor,
  ws: string,
  q: Record<string, string | undefined>,
  kind: "routines" | "proposals" | "runs",
  id?: string,
) {
  const limit = Number(q.limit ?? 50);
  const states = kind === "proposals" ? ["pending", "accepted", "rejected", "expired"] : ["active", "paused"];
  const allowed = [
    "limit",
    "after",
    ...(kind === "runs" ? [] : ["state", "botId", "projectId"]),
    ...(kind === "routines" ? ["failedOnly"] : []),
  ];
  if (
    Object.keys(q).some((k) => !allowed.includes(k)) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (q.state !== undefined && !states.includes(q.state)) ||
    [q.botId, q.projectId].some((x) => x !== undefined && !uuid.test(x)) ||
    (q.failedOnly !== undefined && !["true", "false"].includes(q.failedOnly))
  )
    throw new RoutineError();
  let after = null,
    lastId = null;
  if (q.after !== undefined) {
    const buf = Buffer.from(q.after, "base64url");
    const [date, key, ...extra] = buf.toString().split("|");
    if (
      buf.toString("base64url") !== q.after ||
      !date ||
      !key ||
      extra.length ||
      !uuid.test(key) ||
      !Number.isFinite(Date.parse(date))
    )
      throw new RoutineError();
    after = date;
    lastId = key;
  }
  const history = kind === "runs";
  const time = history ? "u.started_at" : "r.created_at",
    key = history ? "u.id" : "r.id";
  const table = kind === "proposals" ? "routine_proposal" : "routine";
  const rows = await tx.query<{ item: { id: string }; stamp: string }>(
    `SELECT ${history ? runJson : kind === "proposals" ? proposalJson : routineJson} AS item,${time}::text AS stamp
 FROM ${table} r ${linked} ${history ? "JOIN routine_run u ON u.workspace_id=r.workspace_id AND u.routine_id=r.id" : ""}
 WHERE r.workspace_id=$1 AND ($2::uuid IS NULL OR r.bot_id=$2) AND ($3::uuid IS NULL OR r.project_id=$3)
 AND ($4::text IS NULL OR r.state=$4) AND ($5::uuid IS NULL OR r.id=$5)
 ${q.failedOnly === "true" ? "AND r.last_run_status='failed'" : ""}
 AND ($6::timestamptz IS NULL OR (${time},${key})<($6,$7::uuid))
 ORDER BY ${time} DESC,${key} DESC LIMIT $8`,
    [ws, q.botId ?? null, q.projectId ?? null, q.state ?? null, id ?? null, after, lastId, limit + 1],
  );
  const tail = rows[limit - 1];
  return {
    items: rows.slice(0, limit).map((r) => r.item),
    nextCursor: rows.length > limit && tail ? Buffer.from(`${tail.stamp}|${tail.item.id}`).toString("base64url") : null,
  };
}

export async function saveRoutine(
  tx: SqlExecutor,
  device: DeviceAuth,
  socket: VaultSocket | undefined,
  input: RoutineCreateRequest,
  previous?: Routine,
  state: Routine["state"] = "active",
) {
  const ws = device.workspaceId;
  const { botId, projectId, conversationId, name, prompt, triggerKind, triggerConfig, preapprovals } = input;
  const [dm] = await tx.query(
    `SELECT c.id FROM conversation c JOIN bot_project bp USING(workspace_id,bot_id,project_id)
 WHERE c.workspace_id=$1 AND c.bot_id=$2 AND c.project_id=$3 AND c.id=$4 AND c.kind='dm' AND bp.removed_at IS NULL FOR SHARE`,
    [ws, botId, projectId, conversationId],
  );
  if (!dm) throw new RoutineError("not_found");
  const next = await validateDraft(tx, ws, projectId, input, botId);
  const id = previous?.id ?? crypto.randomUUID();
  let config = triggerConfig;
  let secret: string | undefined;
  let endpoint: { hook_id: string; secret_id: string } | undefined;
  if (triggerKind === "webhook" || triggerKind === "github") {
    if (previous) {
      [endpoint] = await tx.query<{ hook_id: string; secret_id: string }>(
        "SELECT hook_id,secret_id FROM webhook_endpoint WHERE workspace_id=$1 AND routine_id=$2",
        [ws, id],
      );
      if (!endpoint) throw new RoutineError("unavailable");
    } else {
      if (!socket) throw new RoutineError("unavailable");
      secret = randomBytes(32).toString("base64url");
      const metadata = await changeSecret(tx, socket, device, {
        kind: "create",
        type: "custom",
        name: `routine-${id}`,
        value: secret,
        access: { botIds: [], projectIds: [], allBots: false, ade: false },
      });
      if (!("id" in metadata) || typeof metadata.id !== "string") throw new RoutineError("unavailable");
      endpoint = { hook_id: crypto.randomUUID(), secret_id: metadata.id };
    }
    config = { ...triggerConfig, hookId: endpoint.hook_id, secretId: endpoint.secret_id };
  }
  const values = [ws, id, name, prompt, JSON.stringify(config), state, state === "active" ? next : null];
  if (previous) {
    await tx.query(
      `UPDATE routine SET name=$3,prompt=$4,trigger_config=$5::text::jsonb,state=$6,next_run_at=$7,version=version+1,updated_at=now() WHERE workspace_id=$1 AND id=$2`,
      values,
    );
    await tx.query("DELETE FROM routine_preapproval WHERE workspace_id=$1 AND routine_id=$2", [ws, id]);
  } else {
    await tx.query(
      `INSERT INTO routine(workspace_id,id,name,prompt,trigger_config,state,next_run_at,bot_id,project_id,conversation_id,trigger_kind)
 VALUES($1,$2,$3,$4,$5::text::jsonb,$6,$7,$8,$9,$10,$11)`,
      [...values, botId, projectId, conversationId, triggerKind],
    );
    if (endpoint)
      await tx.query("INSERT INTO webhook_endpoint(workspace_id,routine_id,hook_id,secret_id) VALUES($1,$2,$3,$4)", [
        ws,
        id,
        endpoint.hook_id,
        endpoint.secret_id,
      ]);
  }
  // Gatilho `email` (#287): a caixa vigiada. Trocar conta ou pasta recomeça a leitura do fim da pasta.
  if (triggerKind === "email") {
    const accountId = String(triggerConfig.accountId).toLowerCase();
    const folder = typeof triggerConfig.folder === "string" ? triggerConfig.folder : "INBOX";
    await tx.query(
      `INSERT INTO mail_watch (workspace_id, routine_id, account_id, folder) VALUES ($1, $2, $3, $4)
       ON CONFLICT (routine_id) DO UPDATE SET account_id = EXCLUDED.account_id, folder = EXCLUDED.folder,
         uid_validity = CASE WHEN mail_watch.account_id = EXCLUDED.account_id AND mail_watch.folder = EXCLUDED.folder
                             THEN mail_watch.uid_validity END,
         last_uid = CASE WHEN mail_watch.account_id = EXCLUDED.account_id AND mail_watch.folder = EXCLUDED.folder
                         THEN mail_watch.last_uid END,
         error_code = NULL`,
      [ws, id, accountId, folder],
    );
  }
  for (const rule of preapprovals)
    await tx.query("INSERT INTO routine_preapproval(workspace_id,routine_id,tool,target_pattern) VALUES($1,$2,$3,$4)", [
      ws,
      id,
      rule.tool,
      rule.targetPattern ?? null,
    ]);
  return { routine: await getRoutine(tx, ws, id), secret };
}

export async function manageEndpoint(
  tx: SqlExecutor,
  device: DeviceAuth,
  socket: VaultSocket | undefined,
  id: string,
  remove: boolean,
) {
  const [row] = await tx.query<{ id: string; version: number }>(
    `SELECT s.id,s.version FROM webhook_endpoint e JOIN vault_secret s ON s.workspace_id=e.workspace_id AND s.id=e.secret_id
 WHERE e.workspace_id=$1 AND e.routine_id=$2 AND s.revoked_at IS NULL FOR UPDATE`,
    [device.workspaceId, id],
  );
  if (!row) {
    if (remove) return;
    throw new RoutineError("not_found");
  }
  if (!socket) throw new RoutineError("unavailable");
  if (remove) {
    await changeSecret(tx, socket, device, { kind: "revoke", id: row.id });
    return;
  }
  const secret = randomBytes(32).toString("base64url");
  await changeSecret(tx, socket, device, { kind: "update", ...row, value: secret });
  return secret;
}
