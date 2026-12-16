/**
 * Importar uma skill (spec M4-08 [4.8.3], regra de segurança 3): arrastar um `.zip` (ou escolher pelo botão, que
 * é o caminho do teclado) ou colar o link do GitHub. O servidor valida o pacote inteiro e guarda uma versão em
 * prévia (`staged`); aqui aparecem os arquivos, a diferença para a versão atual e o aviso dos scripts (guardados
 * como texto, nunca rodam). Nada é publicado antes de "Publicar"; "Descartar" apaga a prévia.
 *
 * Tudo o que vem do pacote é dado de terceiros, mostrado como texto. O motivo de uma recusa aparece traduzido,
 * sem o valor recusado.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Dialog, Icon, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";

import {
  isScriptPath,
  looksLikeGithubUrl,
  reasonSlug,
  type Skill,
  type SkillApi,
  type SkillImportPreview,
  skillFailure,
  zipProblem,
} from "../../lib/bots/skills.ts";
import { SkillDiff, SkillFiles, SkillText } from "./SkillVersions.tsx";

export interface ImportSheetProps {
  readonly api: SkillApi;
  readonly open: boolean;
  readonly advanced: boolean;
  readonly onClose: () => void;
  readonly onPublished: (skill: Skill) => void;
}

type Step = "choose" | "reading" | "preview" | "publishing" | "discarding";
type Problem = { readonly reason: string } | { readonly key: TranslationKey };

export function ImportSheet(props: ImportSheetProps): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const [step, setStep] = createSignal<Step>("choose");
  const [url, setUrl] = createSignal("");
  const [dragging, setDragging] = createSignal(false);
  const [problem, setProblem] = createSignal<Problem>();
  const [preview, setPreview] = createSignal<SkillImportPreview>();
  /** `SKILL.md` da prévia e o da versão atual (para a diferença), quando dá para ler. */
  const [texts, setTexts] = createSignal<{ readonly staged: string; readonly current?: string }>();
  let fileInput: HTMLInputElement | undefined;

  const reasonText = (reason: string) => i18n.t(`skills.reason.${reasonSlug(reason)}` as TranslationKey);
  const problemText = createMemo(() => {
    const current = problem();
    if (current === undefined) return undefined;
    return "reason" in current
      ? i18n.t("skills.import.rejected", { reason: reasonText(current.reason) })
      : i18n.t(current.key);
  });
  const busy = () => step() !== "choose" && step() !== "preview";
  const scripts = createMemo(() => (preview()?.files ?? []).filter((file) => isScriptPath(file.path)).length);

  const reset = () => {
    setStep("choose");
    setPreview(undefined);
    setTexts(undefined);
    setProblem(undefined);
    setDragging(false);
  };

  const fail = (cause: unknown) => {
    const failure = skillFailure(cause);
    if (failure.kind === "reason") setProblem({ reason: failure.reason });
    else if (failure.kind === "offline") setProblem({ key: "skills.errors.offline" });
    else setProblem({ key: "skills.import.failed" });
  };

  async function showPreview(result: SkillImportPreview) {
    setPreview(result);
    setStep("preview");
    try {
      const staged = await props.api.version(result.versionId);
      const from = result.diffFromCurrent?.from.id;
      const current = from === undefined ? undefined : await props.api.version(from);
      setTexts(
        current === undefined ? { staged: staged.content } : { staged: staged.content, current: current.content },
      );
    } catch {
      // Sem o texto, a prévia ainda mostra os arquivos e a diferença por arquivo.
      setTexts(undefined);
    }
  }

  async function run(load: () => Promise<SkillImportPreview>) {
    if (busy()) return;
    setProblem(undefined);
    setStep("reading");
    try {
      await showPreview(await load());
    } catch (cause) {
      setStep("choose");
      fail(cause);
    }
  }

  async function sendZip(file: File | undefined) {
    if (file === undefined) return;
    const local = zipProblem(file);
    if (local !== undefined) {
      setProblem({ reason: local });
      return;
    }
    await run(async () => props.api.importZip(new Uint8Array(await file.arrayBuffer())));
  }

  function sendGithub() {
    if (!looksLikeGithubUrl(url())) {
      setProblem({ reason: "skill.github_invalid_url" });
      return;
    }
    void run(() => props.api.importGithub(url()));
  }

  async function publish() {
    const current = preview();
    if (current === undefined || busy()) return;
    setStep("publishing");
    setProblem(undefined);
    try {
      const skill = await props.api.publish(current);
      reset();
      setUrl("");
      props.onPublished(skill);
    } catch (cause) {
      setStep("preview");
      const failure = skillFailure(cause);
      if (failure.kind === "conflict") setProblem({ key: "skills.import.conflict" });
      else fail(cause);
    }
  }

  async function discard() {
    const current = preview();
    if (busy()) return;
    if (current === undefined) {
      close();
      return;
    }
    setStep("discarding");
    setProblem(undefined);
    try {
      await props.api.discard(current.versionId);
      reset();
      props.onClose();
    } catch (cause) {
      setStep("preview");
      const failure = skillFailure(cause);
      // Já publicada ou descartada em outro lugar: some daqui também.
      if (failure.kind === "notFound" || failure.kind === "conflict") {
        reset();
        props.onClose();
      } else fail(cause);
    }
  }

  function close() {
    if (busy() || preview() !== undefined) return;
    reset();
    props.onClose();
  }

  const mark = (path: string): TranslationKey | undefined => {
    const diff = preview()?.diffFromCurrent;
    if (diff === undefined) return undefined;
    if (diff.added.includes(path)) return "skills.import.added";
    if (diff.changed.includes(path)) return "skills.import.changed";
    return undefined;
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      dismissible={!busy() && preview() === undefined}
      class="sk-import"
      title={i18n.t("skills.import.title")}
      description={
        preview() === undefined ? i18n.t("skills.import.description") : i18n.t("skills.import.previewDescription")
      }
      actions={
        <Show
          when={preview()}
          fallback={
            <Button variant="secondary" disabled={busy()} onClick={() => close()}>
              {i18n.t("skills.cancel")}
            </Button>
          }
        >
          <Button
            variant="secondary"
            loading={step() === "discarding"}
            disabled={step() === "publishing"}
            onClick={() => void discard()}
          >
            {i18n.t("skills.import.discard")}
          </Button>
          <Button
            variant="primary"
            loading={step() === "publishing"}
            disabled={step() === "discarding"}
            onClick={() => void publish()}
          >
            {i18n.t("skills.import.publish")}
          </Button>
        </Show>
      }
    >
      <div class="sk-import-body">
        <Show when={problemText()}>
          {(text) => (
            <div class="notice danger" role="alert">
              <Icon name="alert-circle" />
              <span class="notice-text">{text()}</span>
            </div>
          )}
        </Show>
        <Switch>
          <Match when={step() === "reading"}>
            <p class="cap" role="status">
              {i18n.t("skills.import.reading")}
            </p>
          </Match>
          <Match when={preview()}>
            {(current) => (
              <div class="sk-preview">
                <div class="notice warn" role="note">
                  <Icon name="alert-triangle" />
                  <span class="notice-text">{i18n.t("skills.import.thirdParty")}</span>
                </div>
                <dl class="kv sk-kv">
                  <dt>{i18n.t("skills.import.name")}</dt>
                  <dd class="mono">{current().name}</dd>
                  <dt>{i18n.t("skills.detail.description")}</dt>
                  <dd>{current().description}</dd>
                  <dt>{i18n.t("skills.detail.source")}</dt>
                  <dd>
                    {i18n.t(`skills.source.${current().source.kind}` as TranslationKey)}
                    <Show when={props.advanced && current().source.ref}>
                      {(ref) => <span class="mono sk-ref"> · {ref()}</span>}
                    </Show>
                  </dd>
                  <dt>{i18n.t("skills.import.becomes")}</dt>
                  <dd>
                    <Show when={current().diffFromCurrent} fallback={i18n.t("skills.import.newSkill")}>
                      {(diff) =>
                        i18n.t("skills.import.newVersion", { number: current().number, from: diff().from.number })
                      }
                    </Show>
                  </dd>
                </dl>
                <Show when={scripts() > 0}>
                  <div class="notice warn" role="note">
                    <Icon name="file-code" />
                    <span class="notice-text">{i18n.t("skills.import.scripts", { count: scripts() })}</span>
                  </div>
                </Show>
                <h3 class="sk-sub">{i18n.t("skills.files.title", { count: current().files.length })}</h3>
                <SkillFiles files={current().files} advanced={props.advanced} marks={mark} />
                <Show when={current().diffFromCurrent}>
                  {(diff) => (
                    <>
                      <Show when={diff().removed.length > 0}>
                        <ul class="sk-changes">
                          <For each={diff().removed}>
                            {(path) => <li>{i18n.t("skills.diff.fileRemoved", { path })}</li>}
                          </For>
                        </ul>
                      </Show>
                      <p class="cap">{i18n.t("skills.import.unchanged", { count: diff().unchanged })}</p>
                    </>
                  )}
                </Show>
                <Show when={texts()}>
                  {(text) => (
                    <>
                      <h3 class="sk-sub">{i18n.t("skills.detail.content")}</h3>
                      <Show
                        when={text().current !== undefined}
                        fallback={<SkillText text={text().staged} label={i18n.t("skills.detail.content")} />}
                      >
                        <p class="cap">
                          {i18n.t("skills.diff.legend", {
                            from: current().diffFromCurrent?.from.number ?? 0,
                            to: current().number,
                          })}
                        </p>
                        <SkillDiff
                          before={text().current ?? ""}
                          after={text().staged}
                          label={i18n.t("skills.diff.label", { number: current().number })}
                        />
                      </Show>
                    </>
                  )}
                </Show>
              </div>
            )}
          </Match>
          <Match when={true}>
            {/* Arrastar é atalho: o botão abre o seletor de arquivos e é o caminho do teclado. */}
            {/* biome-ignore lint/a11y/noStaticElementInteractions: drop target only; the button inside is the keyboard path. */}
            <div
              class={["sk-drop", { "is-over": dragging() }]}
              onDragEnter={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                void sendZip(event.dataTransfer?.files?.[0]);
              }}
            >
              <Icon name="file-zip" />
              <p class="sk-drop-title">{i18n.t("skills.import.dropTitle")}</p>
              <p class="cap">{i18n.t("skills.import.dropText")}</p>
              <Button variant="secondary" icon="upload" onClick={() => fileInput?.click()}>
                {i18n.t("skills.import.choose")}
              </Button>
              <input
                ref={fileInput}
                id={`sk-zip-${ids}`}
                class="visually-hidden"
                type="file"
                accept=".zip,application/zip,application/x-zip-compressed"
                tabindex="-1"
                aria-hidden="true"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  void sendZip(file);
                }}
              />
            </div>
            <p class="sk-or cap" aria-hidden="true">
              {i18n.t("skills.import.or")}
            </p>
            <form
              class="sk-github"
              novalidate
              onSubmit={(event) => {
                event.preventDefault();
                sendGithub();
              }}
            >
              <Input
                type="url"
                label={i18n.t("skills.import.githubLabel")}
                help={i18n.t("skills.import.githubHelp")}
                placeholder={i18n.t("skills.import.githubPlaceholder")}
                maxlength={1024}
                value={url()}
                onInput={(event) => setUrl(event.currentTarget.value)}
              />
              <Button type="submit" variant="secondary" icon="brand-github" disabled={url().trim() === ""}>
                {i18n.t("skills.import.fetch")}
              </Button>
            </form>
          </Match>
        </Switch>
      </div>
    </Dialog>
  );
}
