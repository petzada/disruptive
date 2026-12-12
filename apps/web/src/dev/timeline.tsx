/**
 * Dev-only page with the states of the conversation timeline (#/dev/timeline), from
 * design/screens/01-conversa-folha-estados.html: streaming with steps, waiting for you (approval
 * card), tools grouped, long code folded, thinking, finished turn with its footer, stopped by
 * you, usage limit, failure with "Tentar de novo", "Ainda trabalhando" after 20 s, the queue, the
 * skeleton and a long pasted message. Also the approval card of the 1.3.3 (pending command, a
 * question of the agent, the resolved states) and the "+" of the permissions off the default. Sample text is fixture data (like the gallery's): it never
 * ships, so it doesn't go through packages/i18n.
 *
 * URL params (after the hash): `theme=light|dark` and `state=<name>` to show one state alone
 * (see STATES), for screenshots.
 */
import type { Approval, Message, Part, PermissionMode, Thread, ThreadDetail, TurnUsage } from "@disruptive/contracts";
import { I18nProvider } from "@disruptive/i18n";
import { Button } from "@disruptive/ui";
import { type JSX, render } from "@solidjs/web";
import { createSignal, createStore, For, Show } from "solid-js";
import { memoryStore } from "../lib/prefs/storage.ts";
import { applySnapshot, emptyThreadState } from "../lib/thread/state.ts";
import { ApprovalCard } from "../thread/ApprovalCard.tsx";
import { Composer } from "../thread/Composer.tsx";
import { PermissionMenu } from "../thread/PermissionMenu.tsx";
import { QueueList } from "../thread/QueueList.tsx";
import { TimelineSlotsContext } from "../thread/slots.ts";
import { ThreadFooter } from "../thread/ThreadFooter.tsx";
import { TimelineSkeleton } from "../thread/ThreadView.tsx";
import { Timeline } from "../thread/Timeline.tsx";

const BASE = Date.parse("2026-12-01T14:00:00.000Z");
const at = (seconds: number) => new Date(BASE + seconds * 1000).toISOString();

const THREAD: Thread = {
  id: "t1",
  projectId: "loja",
  title: "Corrigir cálculo de imposto no checkout para pedidos com cupom e frete grátis",
  slug: "corrigir-imposto",
  status: "idle",
  workspace: {
    kind: "worktree",
    path: "C:\\dev\\loja-checkout\\.worktrees\\corrigir-imposto",
    branch: "dsr/corrigir-imposto",
    baseRef: "origin/main",
  },
  provider: "claude",
  model: "claude-opus-4-1-20250805",
  permissionMode: "auto",
  contextUsage: { usedTokens: 41_200, windowTokens: 200_000 },
  createdAt: at(0),
  updatedAt: at(0),
};

const CWD = THREAD.workspace.path;
const USAGE: TurnUsage = {
  inputTokens: 38_000,
  outputTokens: 3_200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0.12,
  durationMs: 372_000,
  model: "claude-opus-4-1-20250805",
};

let ids = 0;
const msg = (role: Message["role"], parts: Part[], seconds: number, extra: Partial<Message> = {}): Message => ({
  id: `m${++ids}`,
  threadId: "t1",
  role,
  parts,
  createdAt: at(seconds),
  ...extra,
});
const text = (value: string): Part => ({ type: "text", text: value });
const call = (name: string, input: unknown, extra: Partial<Extract<Part, { type: "toolCall" }>> = {}): Part => ({
  type: "toolCall",
  callId: `c${++ids}`,
  name,
  input,
  status: "done",
  durationMs: 400,
  ...extra,
});
const read = (file: string) => call("Read", { file_path: `${CWD}\\${file}` });

const CODE = `export function calcTax(order: Order): number {
  const base = order.items.reduce((sum, item) => sum + item.price * item.qty, 0);
  // O cupom entra antes do imposto, o frete grátis não muda a base.
  const discounted = Math.max(0, base - (order.coupon?.amount ?? 0));
  const rate = TAX_RATES[order.region] ?? DEFAULT_RATE;
  return round2(discounted * rate);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export const DEFAULT_RATE = 0.12;
export const TAX_RATES: Record<string, number> = { SP: 0.18, RJ: 0.2 };`;

const TEST_OUTPUT = Array.from({ length: 40 }, (_, index) =>
  index === 39 ? " 42 pass, 0 fail" : `✓ checkout > imposto > caso ${index + 1}`,
).join("\n");

const USER_ASK = msg(
  "user",
  [
    text("O imposto do checkout está errado quando o pedido tem cupom e frete grátis. Corrige e roda os testes."),
    { type: "fileRef", path: "src/checkout/tax.ts" },
  ],
  0,
  { turnId: "turn1" },
);

const DONE_TURN = msg(
  "assistant",
  [
    { type: "thinking", text: "O cupom é aplicado depois do imposto. Preciso ver onde a base é calculada." },
    read("src\\checkout\\tax.ts"),
    read("src\\checkout\\order.ts"),
    read("src\\checkout\\coupon.ts"),
    read("src\\checkout\\shipping.ts"),
    call("Grep", { pattern: "calcTax" }),
    call(
      "Edit",
      {
        file_path: `${CWD}\\src\\checkout\\tax.ts`,
        old_string: "const discounted = base;\nreturn round2(base * rate);",
        new_string:
          "const discounted = Math.max(0, base - (order.coupon?.amount ?? 0));\nreturn round2(discounted * rate);",
      },
      { durationMs: 120 },
    ),
    call("Bash", { command: "bun test src/checkout" }, { output: TEST_OUTPUT, durationMs: 8_400 }),
    text(
      `Achei a causa: o cupom era descontado **depois** do imposto, então a base ficava maior.\n\nAgora a base é \`itens − cupom\` e o frete grátis não entra:\n\n\`\`\`ts\n${CODE}\n\`\`\`\n\n- 6 arquivos alterados, +142 −37\n- testes do checkout: **42 ok**`,
    ),
  ],
  20,
  { turnId: "turn1", usage: USAGE },
);

const APPROVAL: Approval = {
  id: "ap1",
  threadId: "t1",
  kind: "command",
  summary: "bun test --coverage",
  detail: "Comando local na worktree",
  status: "approved",
  createdAt: at(400),
  decidedAt: at(410),
} as Approval;

const { decidedAt: _decided, ...UNDECIDED } = APPROVAL;
const PENDING: Approval = { ...UNDECIDED, id: "ap2", status: "pending" };
const PENDING_TEST: Approval = {
  ...UNDECIDED,
  id: "ap3",
  status: "pending",
  summary: "bun test src/checkout --coverage",
  detail: "Rodar os testes do checkout com cobertura na worktree.",
  toolName: "Bash",
};
const QUESTION: Approval = {
  id: "ap4",
  threadId: "t1",
  kind: "question",
  summary: "AskUserQuestion",
  detail: "",
  status: "pending",
  toolName: "AskUserQuestion",
  questions: [
    {
      question: "O frete grátis entra na base do imposto?",
      header: "Imposto",
      multiSelect: false,
      options: [
        { label: "Não entra", description: "A base é itens − cupom (como a nota fiscal faz hoje)." },
        { label: "Entra", description: "A base inclui o frete, mesmo quando ele é grátis." },
      ],
    },
    {
      question: "Quais estados devo cobrir nos testes?",
      header: "Testes",
      multiSelect: true,
      options: [
        { label: "SP", description: "" },
        { label: "RJ", description: "" },
        { label: "MG", description: "" },
      ],
    },
  ],
};
const RESOLVED: Approval[] = [
  { ...PENDING_TEST, id: "r1", status: "approved", decidedAt: at(410) },
  { ...UNDECIDED, id: "r2", status: "denied", summary: "git push --force origin main", decidedAt: at(420) },
  { ...UNDECIDED, id: "r3", status: "pending", summary: "bun run db:migrate" },
  {
    ...QUESTION,
    id: "r4",
    status: "approved",
    decidedAt: at(430),
    answers: {
      "O frete grátis entra na base do imposto?": "Não entra",
      "Quais estados devo cobrir nos testes?": "SP, RJ",
    },
  },
];

interface Scenario {
  readonly title: string;
  readonly thread: Thread;
  readonly messages: Message[];
  readonly approvals?: Approval[];
  readonly queue?: ThreadDetail["queue"];
  /** Seconds after BASE the page's clock shows (for "trabalhando há"). */
  readonly now?: number;
  readonly lastEventAt?: number;
  readonly skeleton?: boolean;
  /** Default permission of the project (the "+" shows a dot off it). */
  readonly projectDefault?: PermissionMode;
}

const STATES: Readonly<Record<string, () => Scenario>> = {
  default: () => ({
    title: "Padrão: turno terminado, ferramentas agrupadas, código e rodapé",
    thread: THREAD,
    messages: [
      USER_ASK,
      DONE_TURN,
      msg("user", [text("Roda com cobertura também.")], 400, { turnId: "turn2" }),
      msg("assistant", [{ type: "approval", approvalId: "ap1" }, text("Cobertura em 91% no checkout.")], 405, {
        turnId: "turn2",
        usage: { ...USAGE, durationMs: 41_000, costUsd: 0.03, outputTokens: 400, inputTokens: 9_000 },
      }),
    ],
    approvals: [APPROVAL],
  }),
  streaming: () => ({
    title: "Em andamento: passos ao vivo e texto em streaming",
    thread: { ...THREAD, status: "running" },
    messages: [
      USER_ASK,
      msg(
        "assistant",
        [
          read("src\\checkout\\tax.ts"),
          read("src\\checkout\\order.ts"),
          call("Edit", { file_path: `${CWD}\\src\\checkout\\tax.ts`, old_string: "a", new_string: "b\nc" }),
          call("Bash", { command: "bun test src/checkout" }, { status: "running" }),
          text("Corrigi a base do imposto. Estou rodando os testes do checkout para confirmar"),
        ],
        5,
        { turnId: "turn1" },
      ),
    ],
    now: 40,
    lastEventAt: 38,
  }),
  waiting: () => ({
    title: "Aguardando você: cartão de aprovação",
    thread: { ...THREAD, status: "waiting" },
    messages: [
      USER_ASK,
      msg("assistant", [read("src\\checkout\\tax.ts"), { type: "approval", approvalId: "ap2" }], 5, {
        turnId: "turn1",
      }),
    ],
    approvals: [PENDING],
    now: 30,
    lastEventAt: 29,
  }),
  slow: () => ({
    title: "Lento: sem notícia há mais de 20 s",
    thread: { ...THREAD, status: "running" },
    messages: [
      USER_ASK,
      msg(
        "assistant",
        [read("src\\checkout\\tax.ts"), call("Bash", { command: "bun test" }, { status: "running" })],
        5,
        { turnId: "turn1" },
      ),
    ],
    now: 72,
    lastEventAt: 30,
    queue: [
      { id: "q1", threadId: "t1", parts: [text("Depois disso, atualiza o CHANGELOG.")], createdAt: at(60) },
      { id: "q2", threadId: "t1", parts: [text("E abre a PR.")], createdAt: at(61) },
    ],
  }),
  stopped: () => ({
    title: "Parada por você",
    thread: THREAD,
    messages: [
      USER_ASK,
      msg("assistant", [read("src\\checkout\\tax.ts"), text("Vou olhar o cálculo do cupom e")], 5, { turnId: "turn1" }),
      msg("system", [{ type: "marker", kind: "interrupted" }], 30, { turnId: "turn1" }),
    ],
  }),
  limit: () => ({
    title: "Limite de uso, com horário de liberação",
    thread: { ...THREAD, status: "error" },
    messages: [
      USER_ASK,
      msg(
        "system",
        [
          {
            type: "error",
            kind: "rate_limit",
            message: "Claude AI usage limit reached",
            retryable: true,
            resetsAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
          },
        ],
        5,
      ),
    ],
  }),
  failed: () => ({
    title: "Falhou: erro com Tentar de novo",
    thread: { ...THREAD, status: "error" },
    messages: [
      USER_ASK,
      msg("assistant", [read("src\\checkout\\tax.ts")], 5, { turnId: "turn1" }),
      msg("system", [{ type: "error", kind: "other", message: "processo encerrado (código 1)", retryable: true }], 9),
    ],
  }),
  long: () => ({
    title: "Texto muito longo: mensagem colada e saída de 2.000 linhas",
    thread: { ...THREAD, workspace: { kind: "folder", path: "C:\\dev\\loja-checkout" } },
    messages: [
      msg("user", [text(Array.from({ length: 400 }, (_, i) => `linha colada ${i + 1} do log de erro`).join("\n"))], 0),
      msg(
        "assistant",
        [
          call(
            "Bash",
            { command: "bun run build --verbose" },
            { output: Array.from({ length: 2000 }, (_, i) => `[build] passo ${i + 1}`).join("\n"), durationMs: 64_000 },
          ),
          call("Bash", { command: "rm -rf dist" }, { status: "error", output: "EBUSY: resource busy", durationMs: 30 }),
          text("O build passou, mas a limpeza de `dist` falhou porque a pasta estava em uso."),
        ],
        5,
        { usage: USAGE },
      ),
    ],
  }),
  loading: () => ({ title: "Primeira carga: esqueleto", thread: THREAD, messages: [], skeleton: true }),
  approval: () => ({
    title: "Aprovação pendente: comando, com Sempre permitir neste projeto",
    thread: { ...THREAD, status: "waiting" },
    messages: [
      USER_ASK,
      msg(
        "assistant",
        [
          read("src\\checkout\\tax.ts"),
          text("Corrigi a base. Quero rodar os testes do checkout com cobertura."),
          { type: "approval", approvalId: "ap3" },
        ],
        5,
        { turnId: "turn1" },
      ),
    ],
    approvals: [PENDING_TEST],
    now: 30,
    lastEventAt: 29,
    projectDefault: "auto",
  }),
  question: () => ({
    title: "Pergunta do agente: opções e outra resposta",
    thread: { ...THREAD, status: "waiting" },
    messages: [USER_ASK, msg("assistant", [{ type: "approval", approvalId: "ap4" }], 5, { turnId: "turn1" })],
    approvals: [QUESTION],
    now: 30,
    lastEventAt: 29,
  }),
  resolved: () => ({
    title: "Resolvidas: aprovada, negada, expirou, pergunta respondida; permissão fora do padrão",
    thread: { ...THREAD, permissionMode: "bypass" },
    projectDefault: "auto",
    messages: [
      USER_ASK,
      msg(
        "assistant",
        [
          { type: "approval", approvalId: "r1" },
          { type: "approval", approvalId: "r2" },
          { type: "approval", approvalId: "r3" },
          { type: "approval", approvalId: "r4" },
          text("Rodei os testes; o push forçado ficou de fora."),
        ],
        5,
        { turnId: "turn1", usage: USAGE },
      ),
    ],
    approvals: RESOLVED,
  }),
};

const defaultState = (): Scenario => (STATES.default as () => Scenario)();

function readParams(): { theme: "light" | "dark"; state: string | undefined } {
  const query = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const state = query.get("state") ?? undefined;
  return {
    theme: query.get("theme") === "dark" ? "dark" : "light",
    state: state !== undefined && state in STATES ? state : undefined,
  };
}

function ScenarioView(props: { readonly scenario: Scenario }): JSX.Element {
  const initial = emptyThreadState("t1");
  applySnapshot(
    initial,
    {
      thread: props.scenario.thread,
      messages: props.scenario.messages,
      approvals: props.scenario.approvals ?? [],
      queue: props.scenario.queue ?? [],
    },
    at(props.scenario.lastEventAt ?? 0),
  );
  const [state, setState] = createStore(initial);
  const busy = props.scenario.thread.status === "running" || props.scenario.thread.status === "waiting";
  // Answers go nowhere: after a short wait the card shows the decision, as the server would.
  const decide = async (
    approvalId: string,
    decision: {
      readonly decision: "approve" | "deny";
      readonly answers?: Readonly<Record<string, string>> | undefined;
    },
  ) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    setState((draft) => {
      const approval = draft.approvals[approvalId] as
        | { status: Approval["status"]; decidedAt?: string; answers?: Record<string, string> }
        | undefined;
      if (approval === undefined) return;
      approval.status = decision.decision === "approve" ? "approved" : "denied";
      approval.decidedAt = new Date().toISOString();
      if (decision.answers !== undefined) approval.answers = { ...decision.answers };
    });
    return undefined;
  };
  const slots = {
    approval: (slot: {
      readonly approval: Approval | undefined;
      readonly approvalId: string;
      readonly live: boolean;
    }) => <ApprovalCard approval={slot.approval} approvalId={slot.approvalId} live={slot.live} onDecide={decide} />,
  };
  const setMode = async (mode: PermissionMode) => {
    setState((draft) => {
      if (draft.thread !== undefined) draft.thread = { ...draft.thread, permissionMode: mode };
    });
    return true;
  };
  return (
    <section class="tl-case">
      <h2 class="tl-case-title">{props.scenario.title}</h2>
      <div class="thread-view tl-frame">
        <header class="thread-head">
          <h1 class="thread-title">{props.scenario.thread.title}</h1>
        </header>
        <Show when={props.scenario.skeleton !== true} fallback={<TimelineSkeleton />}>
          <TimelineSlotsContext value={slots}>
            <Timeline
              state={state}
              now={BASE + (props.scenario.now ?? 0) * 1000}
              onRetry={() => {}}
              onStop={() => {}}
            />
          </TimelineSlotsContext>
        </Show>
        <Composer
          scope={{ threadId: props.scenario.thread.id }}
          store={memoryStore()}
          placeholder={busy ? "Mensagem para depois deste turno" : "Mensagem para o Claude Code"}
          busy={busy}
          onSend={async () => true}
          onStop={() => {}}
          search={async (query) =>
            [
              { path: "src/checkout/tax.ts", kind: "file" as const },
              { path: "src/checkout", kind: "dir" as const },
            ].filter((entry) => entry.path.includes(query))
          }
          header={
            <QueueList
              queue={state.queue}
              paused={state.queuePaused}
              actions={{
                edit: async () => true,
                remove: async () => true,
                sendNow: async () => true,
                pause: async () => true,
                resume: async () => true,
              }}
            />
          }
          footer={
            <ThreadFooter
              thread={state.thread}
              lastUsage={state.lastUsage}
              actions={
                <PermissionMenu
                  mode={state.thread?.permissionMode ?? "auto"}
                  projectDefault={props.scenario.projectDefault ?? "auto"}
                  onChange={setMode}
                />
              }
            />
          }
        />
      </div>
    </section>
  );
}

function TimelineGallery(): JSX.Element {
  const params = readParams();
  const [theme, setTheme] = createSignal(params.theme);
  document.documentElement.dataset.theme = params.theme;
  const names = params.state === undefined ? Object.keys(STATES) : [params.state];
  const pick = (next: "light" | "dark") => {
    setTheme(next);
    document.documentElement.dataset.theme = next;
  };
  return (
    <div class="tl-root">
      <header class="tl-top">
        <strong>Timeline · estados da tela 01</strong>
        <span class="muted small">galeria de desenvolvimento · não vai para o build</span>
        <Button size="sm" pressed={theme() === "light"} onClick={() => pick("light")} icon="sun">
          Claro
        </Button>
        <Button size="sm" pressed={theme() === "dark"} onClick={() => pick("dark")} icon="moon">
          Escuro
        </Button>
      </header>
      <For each={names}>{(name) => <ScenarioView scenario={(STATES[name] ?? defaultState)()} />}</For>
    </div>
  );
}

export function mount(root: HTMLElement): void {
  const style = document.createElement("style");
  style.textContent = `
    .tl-root { background: var(--color-canvas); color: var(--color-text); min-height: 100vh; }
    .tl-top { display: flex; gap: var(--space-3); align-items: center; padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--color-divider); position: sticky; top: 0; background: var(--color-canvas); z-index: 2; }
    .tl-case { padding: var(--space-4); }
    .tl-case-title { font-size: var(--text-small); color: var(--color-text-muted); margin: 0 0 var(--space-2); font-weight: var(--weight-medium); }
    .tl-frame { height: 760px; border: 1px solid var(--color-divider); border-radius: var(--radius-lg); overflow: hidden; }
  `;
  document.head.append(style);
  render(
    () => (
      <I18nProvider locale="pt-BR">
        <TimelineGallery />
      </I18nProvider>
    ),
    root,
  );
}
