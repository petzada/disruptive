/**
 * Dev-only page with the states of the Context tab of the right panel (#/dev/context): CI failing
 * with reviews and "Corrigir", CI running with the context bar in red, a failed setup with its
 * output, a merged PR with local changes (the card), an archived thread in the project folder, and
 * the loading and error states. The header chips of the CI are at the top. Sample text is fixture
 * data (like the gallery's): it never ships, so it doesn't go through packages/i18n.
 *
 * Every panel runs the real controller over an in-memory server: "Corrigir", "Tentar de novo",
 * "Arquivar" (the first archive answers `WorktreeDirty`) and "Manter" work and can be clicked.
 *
 * URL params (after the hash): `theme=light|dark` and `state=<name>` to show one state alone.
 */
import type { DiffFile, PrStatus, Thread, ThreadDetail, ThreadPr } from "@disruptive/contracts";
import { I18nProvider } from "@disruptive/i18n";
import { Button } from "@disruptive/ui";
import { type JSX, render } from "@solidjs/web";
import { createSignal, For, Show } from "solid-js";

import { CiChip } from "../context/CiChip.tsx";
import { ContextPanel } from "../context/ContextPanel.tsx";
import { type ContextApi, createContextController } from "../lib/context/store.ts";
import { createDiffController, type DiffApi } from "../lib/diff/store.ts";

const AT = "2026-12-12T14:00:00.000Z";
const AGO = new Date(Date.now() - 90_000).toISOString();

const base: Thread = {
  id: "t1",
  projectId: "loja",
  title: "Corrigir cálculo de imposto no checkout",
  slug: "corrigir-imposto",
  status: "idle",
  workspace: {
    kind: "worktree",
    path: "C:\\Users\\Marcio\\.disruptive\\worktrees\\loja-checkout\\corrigir-imposto",
    branch: "dsr/corrigir-imposto",
    baseRef: "origin/main",
  },
  provider: "claude",
  model: "claude-opus-4-1-20250805",
  effort: "high",
  permissionMode: "auto",
  contextUsage: { usedTokens: 124_000, windowTokens: 200_000 },
  issue: {
    number: 42,
    url: "https://github.com/acme/loja/issues/42",
    title: "Imposto errado com cupom e frete grátis",
  },
  createdAt: AT,
  updatedAt: AT,
};

const pr = (over: Partial<PrStatus> = {}): PrStatus => ({
  number: 128,
  url: "https://github.com/acme/loja/pull/128",
  state: "open",
  draft: false,
  mergeable: true,
  headSha: "abc123",
  checks: "failing",
  checkList: [
    { name: "ci / typecheck", status: "passed", kind: "checkRun", url: "https://github.com/acme/loja/actions/runs/1" },
    {
      name: "ci / test (ubuntu-latest)",
      status: "failed",
      kind: "checkRun",
      url: "https://github.com/acme/loja/actions/runs/2",
    },
    { name: "ci / lint", status: "passed", kind: "checkRun" },
    { name: "vercel", status: "pending", kind: "status" },
  ],
  reviews: [
    { id: 1, author: "maria-revisora", state: "changesRequested", body: "" },
    { id: 2, author: "joao", state: "approved", body: "" },
  ],
  pendingComments: [
    { id: 10, author: "maria-revisora", path: "src/checkout/tax.ts", line: 12, body: "", createdAt: AT },
    { id: 11, author: "maria-revisora", path: "src/checkout/tax.ts", line: 40, body: "", createdAt: AT },
  ],
  pendingReviews: [{ id: 1, author: "maria-revisora", state: "changesRequested", body: "" }],
  canFix: true,
  checkedAt: AGO,
  ...over,
});

const summary = (status: PrStatus): ThreadPr => ({
  number: status.number,
  url: status.url,
  state: status.state,
  checks: status.checks,
});

const FILES: DiffFile[] = [
  { path: "src/checkout/tax.ts", status: "M", additions: 48, deletions: 21, binary: false },
  { path: "src/checkout/discount.ts", status: "M", additions: 12, deletions: 16, binary: false },
  { path: "src/checkout/__tests__/tax.test.ts", status: "A", additions: 82, deletions: 0, binary: false },
  {
    path: "src/checkout/__tests__/fixtures/pedidos-cupom-100-frete-gratis-com-endereco-longo.json",
    status: "A",
    additions: 40,
    deletions: 0,
    binary: false,
  },
  { path: "src/checkout/legacy.ts", status: "D", additions: 0, deletions: 30, binary: false },
  { path: "CHANGELOG.md", status: "M", additions: 3, deletions: 0, binary: false },
];

const SETUP_LOG = [
  "PS> .disruptive/setup.ps1",
  "bun install v1.4.5",
  "Resolving dependencies",
  "error: GET https://registry.npmjs.org/@acme%2fprivado - 401",
  "error: falha ao instalar @acme/privado@^2.1.0",
  "O script terminou com o código 1.",
].join("\n");

interface Case {
  readonly name: string;
  readonly title: string;
  readonly detail?: ThreadDetail;
  readonly pr?: PrStatus;
  readonly files?: DiffFile[];
  readonly loadFails?: boolean;
  readonly hang?: boolean;
}

const detail = (thread: Thread, setupOutput?: string): ThreadDetail => ({
  thread,
  messages: [],
  queue: [],
  approvals: [],
  ...(setupOutput === undefined ? {} : { setupOutput }),
});

const failing = pr();
const running = pr({
  checks: "pending",
  checkList: [
    { name: "ci / typecheck", status: "passed", kind: "checkRun" },
    { name: "ci / test (ubuntu-latest)", status: "pending", kind: "checkRun" },
  ],
  reviews: [],
  pendingComments: [],
  pendingReviews: [],
  canFix: false,
});
const merged = pr({
  state: "merged",
  checks: "passing",
  checkList: [{ name: "ci / test", status: "passed", kind: "checkRun" }],
  reviews: [{ id: 2, author: "joao", state: "approved", body: "" }],
  pendingComments: [],
  pendingReviews: [],
  canFix: false,
  mergedAt: AT,
});

const CASES: readonly Case[] = [
  {
    name: "ci-falhou",
    title: "CI falhou, review pedindo mudanças, Corrigir",
    detail: detail({ ...base, pr: summary(failing) }),
    pr: failing,
    files: FILES,
  },
  {
    name: "ci-rodando",
    title: "CI rodando, contexto acima de 85%, sem issue",
    detail: detail({
      ...base,
      issue: undefined as never,
      contextUsage: { usedTokens: 176_000, windowTokens: 200_000 },
      pr: summary(running),
      setup: {
        status: "succeeded",
        kind: "install",
        command: "bun install",
        startedAt: AT,
        finishedAt: AT,
        exitCode: 0,
      },
    }),
    pr: running,
    files: FILES.slice(0, 2),
  },
  {
    name: "setup-falhou",
    title: "Setup falhou (saída aberta), sem PR",
    detail: detail(
      {
        ...base,
        status: "error",
        contextUsage: undefined as never,
        issue: undefined as never,
        setup: {
          status: "failed",
          kind: "script",
          command: ".disruptive/setup.ps1",
          startedAt: AT,
          finishedAt: AT,
          exitCode: 1,
          failure: "exit",
        },
      },
      SETUP_LOG,
    ),
    files: [],
  },
  {
    name: "mergeada",
    title: "PR mergeada com mudanças locais",
    detail: detail({ ...base, pr: summary(merged), cleanup: "notified", permissionMode: "bypass" }),
    pr: merged,
    files: FILES.slice(0, 1),
  },
  {
    name: "arquivada",
    title: "Arquivada, na pasta do projeto",
    detail: detail({
      ...base,
      status: "archived",
      workspace: { kind: "folder", path: "C:\\dev\\loja-checkout" },
      model: "default",
      effort: undefined as never,
      issue: undefined as never,
      contextUsage: { usedTokens: 150_000, windowTokens: 200_000 },
    }),
    files: [],
  },
  { name: "carregando", title: "Primeira carga", hang: true },
  { name: "erro", title: "Não carregou", loadFails: true },
];

/** Drops the keys set to `undefined as never` above (optional keys are absent, never undefined). */
function clean(value: ThreadDetail): ThreadDetail {
  return { ...value, thread: JSON.parse(JSON.stringify(value.thread)) as Thread };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeContextApi(item: Case): ContextApi {
  let archives = 0;
  let thread = item.detail === undefined ? undefined : clean(item.detail).thread;
  const current = (): Thread => {
    if (thread === undefined) throw { _tag: "NotFound" };
    return thread;
  };
  return {
    get: async () => {
      if (item.hang === true) return new Promise<ThreadDetail>(() => {});
      await wait(150);
      if (item.loadFails === true || item.detail === undefined) throw { _tag: "GitError", stderr: "x" };
      return { ...clean(item.detail), thread: current() };
    },
    prStatus: async () => {
      await wait(400);
      if (item.pr === undefined) throw { _tag: "NotFound" };
      return item.pr;
    },
    compact: async () => {
      await wait(400);
    },
    fixFailures: async () => {
      await wait(600);
      return { sent: true };
    },
    rerunSetup: async () => {
      await wait(600);
      thread = {
        ...current(),
        status: "idle",
        setup: {
          status: "running",
          kind: "script",
          command: ".disruptive/setup.ps1",
          startedAt: new Date().toISOString(),
        },
      };
      return thread;
    },
    skipSetup: async () => {
      await wait(400);
      const setup = current().setup;
      thread = {
        ...current(),
        status: "idle",
        ...(setup === undefined ? {} : { setup: { ...setup, status: "skipped" } }),
      };
      return thread;
    },
    archive: async (payload) => {
      await wait(500);
      archives++;
      if (payload.removeWorktree && payload.force !== true && archives === 1) throw { _tag: "WorktreeDirty" };
      thread = { ...current(), status: "archived" };
    },
    keepWorktree: async () => {
      await wait(400);
      thread = { ...current(), cleanup: "kept" };
      return thread;
    },
  };
}

function fakeDiffApi(files: DiffFile[] | undefined): DiffApi {
  return {
    get: async (payload) => {
      await wait(200);
      return { base: payload.base, baseSha: "abc", baseRef: "origin/main", files: files ?? [] };
    },
    discard: async () => {},
    send: async () => {},
  };
}

function Panel(props: { readonly item: Case }): JSX.Element {
  const api = fakeContextApi(props.item);
  const controller = createContextController(api, "t1");
  // The real tab reloads on every `thread.updated`; here the actions update the thread through the fake.
  const wrapped = {
    ...controller,
    archive: async (options: { removeWorktree: boolean; force?: boolean }) => {
      const outcome = await controller.archive(options);
      if (outcome === "archived") await controller.load();
      return outcome;
    },
  };
  const files = createDiffController(fakeDiffApi(props.item.files), "t1");
  // Out of the component body: Solid forbids writing to a store while the component is created.
  queueMicrotask(() => {
    void controller.load();
    void files.load();
  });
  return (
    <ContextPanel
      controller={wrapped}
      files={props.item.files === undefined ? undefined : files}
      projectName="loja-checkout"
      revealFolder={props.item.name === "ci-falhou" ? () => {} : undefined}
      onOpenFile={() => {}}
      onOpenReview={() => {}}
    />
  );
}

function readParams(): { theme: "light" | "dark"; state: string | undefined } {
  const query = new URLSearchParams(location.hash.split("?")[1] ?? "");
  return { theme: query.get("theme") === "dark" ? "dark" : "light", state: query.get("state") ?? undefined };
}

function ContextGallery(): JSX.Element {
  const params = readParams();
  const [theme, setTheme] = createSignal(params.theme);
  document.documentElement.dataset.theme = params.theme;
  const pick = (next: "light" | "dark") => {
    setTheme(next);
    document.documentElement.dataset.theme = next;
  };
  const cases = CASES.filter((item) => params.state === undefined || item.name === params.state);
  const chips: ThreadPr[] = [summary(running), summary(failing), summary(pr({ checks: "passing" })), summary(merged)];
  return (
    <div class="cxg-root">
      <div class="cxg-top">
        <strong>Aba Contexto</strong>
        <Button size="sm" pressed={theme() === "light"} onClick={() => pick("light")} icon="sun">
          Claro
        </Button>
        <Button size="sm" pressed={theme() === "dark"} onClick={() => pick("dark")} icon="moon">
          Escuro
        </Button>
        <span class="cxg-chips">
          <For each={chips}>{(item) => <CiChip pr={item} />}</For>
        </span>
      </div>
      <div class="cxg-grid">
        <For each={cases}>
          {(item) => (
            <div class="cxg-case" data-state={item.name}>
              <p class="cxg-title">{item.title}</p>
              <aside class="panel cxg-frame">
                <div class="right-tabs">
                  <div class="tab-panel">
                    <Show when={item}>{(current) => <Panel item={current()} />}</Show>
                  </div>
                </div>
              </aside>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

export function mount(root: HTMLElement): void {
  const style = document.createElement("style");
  style.textContent = `
    .cxg-root { background: var(--color-canvas); color: var(--color-text); min-height: 100vh; }
    .cxg-top { display: flex; gap: var(--space-3); align-items: center; padding: var(--space-3) var(--space-4); border-bottom: 1px solid var(--color-divider); position: sticky; top: 0; background: var(--color-canvas); z-index: 2; }
    .cxg-chips { display: flex; gap: var(--space-2); margin-left: var(--space-4); }
    .cxg-grid { display: flex; flex-wrap: wrap; gap: var(--space-4); padding: var(--space-4); align-items: flex-start; }
    .cxg-title { font-size: var(--text-small); color: var(--color-text-muted); margin: 0 0 var(--space-2); font-weight: var(--weight-medium); }
    .cxg-frame { width: 340px; height: 860px; border: 1px solid var(--color-divider); border-radius: var(--radius-lg); overflow: hidden; }
  `;
  document.head.append(style);
  render(
    () => (
      <I18nProvider locale="pt-BR">
        <ContextGallery />
      </I18nProvider>
    ),
    root,
  );
}
