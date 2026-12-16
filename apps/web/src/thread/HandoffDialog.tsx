import {
  type Bot,
  type BotProject,
  type CaseHandoffCreateRequest,
  HANDOFF_MAX_FILE_BYTES,
  HANDOFF_MAX_FILES,
  HANDOFF_MAX_TOTAL_BYTES,
  HANDOFF_OBJECTIVE_MAX_LENGTH,
  HANDOFF_SECTION_MAX_LENGTH,
  type HandoffPrepared,
  type HandoffPushBranchResult,
  type HandoffSummary,
  isSafeHandoffFilePath,
} from "@disruptive/contracts";
import type { AdeClient } from "@disruptive/contracts/client";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Dialog, Input, Textarea } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { type BotsApi, generateIdempotencyKey } from "../lib/bots/api.ts";

export function localHandoff(client: AdeClient, threadId: string) {
  return {
    prepare: () => client.run((api) => api["handoff.prepare"]({ threadId })),
    read: (paths: string[]) => client.run((api) => api["handoff.readExcerpts"]({ threadId, paths })),
    push: (choice: { allowDirty?: boolean; commitMessage?: string }) =>
      client.run((api) => api["handoff.pushBranch"]({ threadId, ...choice })),
    record: (handoffId: string, botName: string, projectName: string) =>
      client.run((api) => api["handoff.recordSent"]({ threadId, handoffId, botName, projectName })),
  };
}

interface Props {
  local: ReturnType<typeof localHandoff>;
  api: Pick<BotsApi, "projects" | "passCase"> | undefined;
  bots: readonly Pick<Bot, "id" | "name">[];
  online: boolean;
  onClose: () => void;
  onSent: () => void;
}

const sections = ["objective", "done", "remaining"] as const;

export function HandoffDialog(props: Props): JSX.Element {
  const { t } = useI18n();
  const [draft, setDraft] = createSignal<HandoffPrepared>();
  const [summary, setSummary] = createSignal<HandoffSummary>({ objective: "", done: "", remaining: "" });
  const [projects, setProjects] = createSignal<BotProject[]>([]);
  const [destination, setDestination] = createSignal("");
  const [push, setPush] = createSignal(false);
  const [choice, setChoice] = createSignal<"commit" | "existing">();
  const [message, setMessage] = createSignal("");
  const [files, setFiles] = createSignal(new Map<string, "repo_ref" | "snippet">());
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<TranslationKey>();
  const [pushed, setPushed] = createSignal<HandoffPushBranchResult>();
  const [sent, setSent] = createSignal<{ id: string; bot: string; project: string }>();
  // Uma falha de rede pode ocorrer depois da gravação. Repita o mesmo corpo e a mesma chave.
  let pending: { key: string; body: CaseHandoffCreateRequest } | undefined;
  let sending = false;

  async function load() {
    setLoading(true);
    setError(undefined);
    try {
      if (!draft()) {
        const data = await props.local.prepare();
        setDraft(data);
        setSummary(data.summary);
        setPush(Boolean(data.repo && data.branch));
        const selected = new Map<string, "repo_ref" | "snippet">();
        for (const file of data.suggestedFiles)
          if (file.selected && isSafeHandoffFilePath(file.path)) selected.set(file.path, "repo_ref");
        setFiles(selected);
      }
      if (!props.api) throw new Error();
      setProjects(await props.api.projects());
    } catch {
      setError(draft() ? "thread.handoff.offline" : "thread.handoff.prepareError");
    } finally {
      setLoading(false);
    }
  }
  onSettled(() => {
    void load();
  });

  const options = createMemo(() => {
    const repo = draft()?.repo?.toLowerCase();
    const bots = new Map(props.bots.map((bot) => [bot.id, bot]));
    return projects()
      .filter((p) => !p.archivedAt)
      .flatMap((project) => {
        const linked = project.repos.some((r) => r.repo === repo);
        return project.botIds.flatMap((id) => {
          const bot = bots.get(id);
          return bot ? [{ bot, project, linked, key: `${id}:${project.id}` }] : [];
        });
      })
      .sort((a, b) => Number(b.linked) - Number(a.linked) || Number(a.project.personal) - Number(b.project.personal));
  });
  const target = createMemo(
    () => options().find((o) => o.key === destination()) ?? (!destination() ? options()[0] : undefined),
  );
  const suggestions = createMemo(
    () => draft()?.suggestedFiles.filter((file) => isSafeHandoffFilePath(file.path)) ?? [],
  );
  const needsChoice = () => push() && !pushed() && draft()?.dirty;
  const invalidFiles = () =>
    files().size > HANDOFF_MAX_FILES ||
    suggestions().reduce((total, file) => total + (files().get(file.path) === "snippet" ? file.sizeBytes : 0), 0) >
      HANDOFF_MAX_TOTAL_BYTES;
  // O resumo gerado pode citar caminhos absolutos mesmo quando as sugestões são relativas.
  const localPath = () =>
    sections.some((section) =>
      /(?:\b[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:home|Users)\/[^/\s]+\/)/i.test(summary()[section]),
    );
  const valid = () =>
    Boolean(
      target() &&
        (props.online || sent()) &&
        !localPath() &&
        !loading() &&
        summary().objective.trim() &&
        !invalidFiles() &&
        (!needsChoice() || choice() === "existing" || (choice() === "commit" && message().trim())),
    );
  function select(path: string, kind?: "repo_ref" | "snippet") {
    const next = new Map(files());
    if (kind) next.set(path, kind);
    else next.delete(path);
    setFiles(next);
  }

  async function submit() {
    const data = draft(),
      to = target(),
      api = props.api;
    if (sending || !data || !to || !api || !valid()) return;
    sending = true;
    setBusy(true);
    setError(undefined);
    let failure: TranslationKey = "thread.handoff.fileError";
    try {
      let receipt = sent();
      if (!receipt) {
        const selected = Array.from(files());
        const key = JSON.stringify([to.key, summary(), selected, push()]);
        if (pending?.key !== key) {
          const paths = selected.filter(([, kind]) => kind === "snippet").map(([path]) => path);
          const excerpts = paths.length ? (await props.local.read(paths)).files : [];
          const attachments = selected.map(([path, kind]) => {
            if (kind === "repo_ref") return { path, kind };
            const file = excerpts.find((f) => f.path === path);
            if (!file) throw new Error();
            return { ...file, kind };
          });
          failure = "thread.handoff.pushError";
          let git = pushed();
          if (push() && !git) {
            git = await props.local.push(
              !needsChoice() ? {} : choice() === "commit" ? { commitMessage: message().trim() } : { allowDirty: true },
            );
            setPushed(git);
          }
          pending = {
            key,
            body: {
              botId: to.bot.id,
              projectId: to.project.id,
              sourceThreadId: data.threadId,
              clientMessageId: generateIdempotencyKey(),
              ...(data.repo ? { repo: data.repo } : {}),
              ...(git ? { branch: git.branch, commitSha: git.commitSha } : {}),
              summary: summary(),
              files: attachments,
            },
          };
        }
        failure = "thread.handoff.sendError";
        const { handoffId } = await api.passCase(pending.body);
        receipt = { id: handoffId, bot: to.bot.name, project: to.project.name };
        setSent(receipt);
      }
      failure = "thread.handoff.recordError";
      await props.local.record(receipt.id, receipt.bot, receipt.project);
      props.onSent();
    } catch {
      setError(failure);
    } finally {
      sending = false;
      setBusy(false);
    }
  }
  function shortcut(e: KeyboardEvent) {
    if (e.defaultPrevented || e.isComposing) return;
    if (e.key === "Escape" && !sending) {
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.ctrlKey && e.key === "Enter") {
      e.preventDefault();
      void submit();
    }
  }
  window.addEventListener("keydown", shortcut);
  onCleanup(() => window.removeEventListener("keydown", shortcut));
  return (
    <Dialog
      open={true}
      class="add-dialog"
      title={t("thread.handoff.title")}
      description={t("thread.handoff.description")}
      dismissible={!busy()}
      onOpenChange={(open) => {
        if (!open && !busy()) props.onClose();
      }}
      actions={
        <>
          <Button disabled={busy()} onClick={props.onClose}>
            {t("ui.close")}
          </Button>
          <Show
            when={!loading() && (!draft() || !target())}
            fallback={
              <Button variant="primary" disabled={!valid()} loading={busy()} onClick={() => void submit()}>
                {sent() ? t("thread.retry") : t("thread.handoff.send")}
              </Button>
            }
          >
            <Button onClick={() => void load()}>{t("thread.retry")}</Button>
          </Show>
        </>
      }
    >
      <fieldset
        disabled={busy() || Boolean(sent())}
        style={{
          display: "grid",
          gap: "var(--space-3)",
          overflow: "auto",
          "min-width": "0",
          border: "none",
          margin: "0",
          padding: "var(--space-2)",
        }}
      >
        <Show when={loading()}>
          <span role="status">{t("thread.handoff.loading")}</span>
        </Show>
        <Show when={draft()}>
          {(data) => (
            <>
              <label class="field">
                {t("thread.handoff.destination")}
                <select
                  class="text"
                  style={{ width: "100%", color: "var(--color-text)", background: "var(--color-surface)" }}
                  value={target()?.key ?? ""}
                  onChange={(e) => setDestination(e.currentTarget.value)}
                >
                  <For each={options()}>
                    {(o) => (
                      <option value={o.key}>
                        {o.bot.name} · {o.project.name}
                      </option>
                    )}
                  </For>
                </select>
              </label>
              <Show when={data().repo && target()?.project.repos.length && !target()?.linked}>
                <div class="notice warn">{t("thread.handoff.warning", { repo: data().repo ?? "" })}</div>
              </Show>
              <For each={sections}>
                {(section) => (
                  <Textarea
                    rows={2}
                    required={section === "objective"}
                    maxlength={section === "objective" ? HANDOFF_OBJECTIVE_MAX_LENGTH : HANDOFF_SECTION_MAX_LENGTH}
                    label={t(`thread.handoff.${section}`)}
                    value={summary()[section]}
                    onInput={(e) => setSummary({ ...summary(), [section]: e.currentTarget.value })}
                  />
                )}
              </For>
              <Show when={data().repo && data().branch}>
                <label>
                  <input
                    type="checkbox"
                    checked={push()}
                    disabled={Boolean(pushed())}
                    onChange={(e) => setPush(e.currentTarget.checked)}
                  />{" "}
                  {t("thread.handoff.push")} · {data().repo} / {data().branch}
                </label>
              </Show>
              <Show when={needsChoice()}>
                <strong>{t("thread.handoff.dirty")}</strong>
                <For each={["existing", "commit"] as const}>
                  {(mode) => (
                    <label>
                      <input type="radio" name="git" checked={choice() === mode} onChange={() => setChoice(mode)} />{" "}
                      {t(`thread.handoff.${mode}`)}
                    </label>
                  )}
                </For>
                <Show when={choice() === "commit"}>
                  <Input
                    label={t("thread.handoff.message")}
                    value={message()}
                    onInput={(e) => setMessage(e.currentTarget.value)}
                  />
                </Show>
              </Show>
              <Show when={suggestions().length}>
                <strong>{t("thread.handoff.files")}</strong>
                <For each={suggestions()}>
                  {(file) => (
                    <div style={{ "overflow-wrap": "anywhere" }}>
                      <label>
                        <input
                          type="checkbox"
                          checked={files().has(file.path)}
                          onChange={(e) => select(file.path, e.currentTarget.checked ? "repo_ref" : undefined)}
                        />{" "}
                        <code>{file.path}</code>
                      </label>
                      <Show when={files().has(file.path) && file.sizeBytes <= HANDOFF_MAX_FILE_BYTES}>
                        {" "}
                        <label>
                          <input
                            type="checkbox"
                            aria-label={t("thread.handoff.include", { path: file.path })}
                            checked={files().get(file.path) === "snippet"}
                            onChange={(e) => select(file.path, e.currentTarget.checked ? "snippet" : "repo_ref")}
                          />{" "}
                          {t("thread.handoff.snippet")}
                        </label>
                      </Show>
                    </div>
                  )}
                </For>
              </Show>
            </>
          )}
        </Show>
      </fieldset>
      <Show when={localPath()}>
        <div role="alert">{t("thread.handoff.localPath")}</div>
      </Show>
      <Show when={invalidFiles()}>
        <div role="alert">{t("thread.handoff.limits")}</div>
      </Show>
      <Show when={error() || !props.online || (!loading() && !target())}>
        <div class="notice danger" role="alert">
          {t(error() ?? (!props.online ? "thread.handoff.offline" : "thread.handoff.empty"))}
        </div>
      </Show>
    </Dialog>
  );
}
