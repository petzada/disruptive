/**
 * Editor de `SKILL.md` (spec M4-08 [4.8.3]): o texto inteiro num campo mono, com a validação ao vivo embaixo
 * (os mesmos motivos do servidor, traduzidos, sem repetir o valor recusado). Criar publica a versão 1; editar
 * publica a próxima versão com a nota opcional e leva junto os arquivos de apoio de texto da versão atual.
 *
 * Um 409 (a skill mudou em outro lugar) recarrega a skill e mantém o texto digitado: salvar de novo usa a versão
 * nova. A recusa do servidor aparece pelo motivo (`skills.reason.*`).
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Icon, Input, Textarea } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";

import {
  carriedFiles,
  checkSkillDraft,
  reasonSlug,
  type Skill,
  type SkillApi,
  type SkillVersionDetail,
  skillFailure,
} from "../../lib/bots/skills.ts";

export interface SkillEditorProps {
  readonly api: SkillApi;
  /** A skill que ganha uma nova versão; sem ela, cria uma skill nova. */
  readonly skill?: Skill | undefined;
  /** A versão atual (o texto que abre no editor e os arquivos de apoio que seguem). */
  readonly detail?: SkillVersionDetail | undefined;
  readonly onSaved: (skill: Skill) => void;
  readonly onCancel: () => void;
}

type Problem =
  | { readonly kind: "reason"; readonly reason: string }
  | { readonly kind: "key"; readonly key: TranslationKey };

export function SkillEditor(props: SkillEditorProps): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const [content, setContent] = createSignal(props.detail?.content ?? i18n.t("skills.editor.template"));
  const [note, setNote] = createSignal("");
  const [base, setBase] = createSignal<Skill | undefined>(props.skill);
  const [busy, setBusy] = createSignal(false);
  const [problem, setProblem] = createSignal<Problem>();
  const [conflict, setConflict] = createSignal(false);

  const creating = () => props.skill === undefined;
  const check = createMemo(() => checkSkillDraft(content(), props.skill?.name));
  const carried = createMemo(() => carriedFiles(props.detail));
  const reasonText = (reason: string) => i18n.t(`skills.reason.${reasonSlug(reason)}` as TranslationKey);
  const problemText = createMemo(() => {
    const current = problem();
    if (current === undefined) return undefined;
    return current.kind === "reason"
      ? i18n.t("skills.errors.rejected", { reason: reasonText(current.reason) })
      : i18n.t(current.key);
  });

  async function save() {
    if (busy() || check().issues.length > 0) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const current = base();
      const saved =
        current === undefined
          ? await props.api.create(content())
          : await props.api.addVersion(current, { content: content(), files: carried().files, note: note() });
      props.onSaved(saved);
    } catch (cause) {
      const failure = skillFailure(cause);
      if (failure.kind === "reason") setProblem({ kind: "reason", reason: failure.reason });
      else if (failure.kind === "conflict" && base() !== undefined) {
        // Mudou em outro lugar: pega a versão nova e mantém o texto.
        try {
          const fresh = await props.api.get(base()?.id ?? "");
          setBase(fresh);
          setConflict(true);
        } catch {
          setProblem({ kind: "key", key: "skills.errors.save" });
        }
      } else if (failure.kind === "conflict") setProblem({ kind: "key", key: "skills.errors.nameTaken" });
      else if (failure.kind === "offline") setProblem({ kind: "key", key: "skills.errors.offline" });
      else setProblem({ kind: "key", key: "skills.errors.save" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      class="card sk-editor"
      aria-labelledby={`sk-editor-title-${ids}`}
      novalidate
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          void save();
        }
      }}
    >
      <div class="card-head">
        <Icon name="pencil" />
        <b id={`sk-editor-title-${ids}`}>
          <Show when={props.skill} fallback={i18n.t("skills.editor.createTitle")}>
            {(skill) => i18n.t("skills.editor.editTitle", { name: skill().name })}
          </Show>
        </b>
      </div>
      <div class="card-body sk-editor-body">
        <p class="cap">{i18n.t("skills.editor.intro")}</p>
        <Show when={conflict()}>
          <div class="notice" role="status">
            <Icon name="info-circle" />
            <span class="notice-text">{i18n.t("skills.editor.conflict")}</span>
          </div>
        </Show>
        <Textarea
          id={`sk-editor-content-${ids}`}
          class="sk-editor-text"
          label={i18n.t("skills.editor.content")}
          help={i18n.t("skills.editor.contentHelp")}
          mono
          rows={18}
          spellcheck={false}
          value={content()}
          onInput={(event) => setContent(event.currentTarget.value)}
        />
        <div id={`sk-editor-checks-${ids}`} class="sk-checks" aria-live="polite">
          <Show
            when={check().issues.length > 0}
            fallback={
              <p class="sk-check is-ok">
                <Icon name="circle-check" />
                <span>{i18n.t("skills.editor.valid", { name: check().name })}</span>
              </p>
            }
          >
            <p class="cap">{i18n.t("skills.editor.fix")}</p>
            <ul class="sk-check-list">
              <For each={check().issues}>
                {(issue) => (
                  <li class="sk-check is-bad">
                    <Icon name="alert-circle" />
                    <span>{reasonText(issue)}</span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
        <Show when={!creating()}>
          <Input
            label={i18n.t("skills.editor.note")}
            optional={i18n.t("skills.editor.optional")}
            help={i18n.t("skills.editor.noteHelp")}
            maxlength={300}
            value={note()}
            onInput={(event) => setNote(event.currentTarget.value)}
          />
          <Show when={carried().files.length > 0}>
            <p class="cap">{i18n.t("skills.editor.carried", { count: carried().files.length })}</p>
          </Show>
          <Show when={carried().dropped.length > 0}>
            <div class="notice warn" role="note">
              <Icon name="alert-triangle" />
              <span class="notice-text">{i18n.t("skills.editor.dropped", { count: carried().dropped.length })}</span>
            </div>
          </Show>
        </Show>
        <Show when={problemText()}>
          {(text) => (
            <div class="notice danger" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">{text()}</span>
            </div>
          )}
        </Show>
        <div class="card-actions">
          <Button
            type="submit"
            variant="primary"
            shortcut={i18n.t("skills.editor.keys")}
            aria-keyshortcuts="Control+Enter"
            loading={busy()}
            disabled={check().issues.length > 0}
          >
            {creating() ? i18n.t("skills.editor.create") : i18n.t("skills.editor.publish")}
          </Button>
          <Button variant="ghost" disabled={busy()} onClick={() => props.onCancel()}>
            {i18n.t("skills.editor.cancel")}
          </Button>
        </div>
      </div>
    </form>
  );
}
