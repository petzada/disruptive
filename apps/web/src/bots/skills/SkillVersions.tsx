/**
 * Uma skill (spec M4-08 [4.8.3]): descrição, origem, o `SKILL.md` atual como texto, os arquivos (scripts marcados:
 * guardados como texto, nunca rodam) e o histórico de versões. Escolher uma versão mostra a diferença em linhas
 * para a atual (o diff de `guide-proposta.html`) e oferece "Voltar para esta versão".
 *
 * Um 409 (outra mudança chegou antes) recarrega a skill e as versões e mostra um aviso neutro.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Badge, Button, Dialog, Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";

import { lineDiff } from "../../lib/bots/decisions.ts";
import {
  formatBytes,
  isScriptPath,
  type Skill,
  type SkillApi,
  type SkillVersion,
  type SkillVersionDetail,
  skillFailure,
} from "../../lib/bots/skills.ts";

const SIGN = { same: " ", add: "+", del: "−" } as const;
const LINE_LABEL = {
  same: "skills.diff.unchanged",
  add: "skills.diff.added",
  del: "skills.diff.removed",
} as const satisfies Record<keyof typeof SIGN, TranslationKey>;

/** Diferença em linhas, sempre como texto (nunca HTML). */
export function SkillDiff(props: { readonly before: string; readonly after: string; readonly label: string }) {
  const i18n = useI18n();
  const lines = createMemo(() => lineDiff(props.before, props.after));
  return (
    <ol class="dc-diff sk-diff" aria-label={props.label}>
      <For each={lines()} keyed={false}>
        {(line) => (
          <li class={["dc-diff-line", `is-${line().kind}`]}>
            <span class="dc-diff-sign" aria-hidden="true">
              {SIGN[line().kind]}
            </span>
            <span class="visually-hidden">{i18n.t(LINE_LABEL[line().kind])} </span>
            <span class="dc-diff-text">{line().text}</span>
          </li>
        )}
      </For>
    </ol>
  );
}

/** O texto de um arquivo, como texto puro, numa região que rola e recebe o foco do teclado. */
export function SkillText(props: { readonly text: string; readonly label: string }): JSX.Element {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region needs focus to scroll by keyboard.
    <section class="sk-pre" tabindex="0" aria-label={props.label}>
      <pre>{props.text}</pre>
    </section>
  );
}

/** Mudanças por arquivo entre duas versões (texto igual ou mesmo tamanho nos binários conta como igual). */
export function fileChanges(from: SkillVersionDetail, to: SkillVersionDetail) {
  const before = new Map(from.files.map((file) => [file.path, file]));
  const after = new Map(to.files.map((file) => [file.path, file]));
  const added = to.files.filter((file) => !before.has(file.path)).map((file) => file.path);
  const removed = from.files.filter((file) => !after.has(file.path)).map((file) => file.path);
  const changed = to.files
    .filter((file) => {
      const old = before.get(file.path);
      return old !== undefined && (old.text !== file.text || old.bytes !== file.bytes);
    })
    .map((file) => file.path);
  return { added, removed, changed };
}

/** Os arquivos de uma versão: caminho, tamanho e, no Avançado, o tipo. Scripts ganham o aviso. */
export function SkillFiles(props: {
  readonly files: readonly { readonly path: string; readonly mime: string; readonly bytes: number }[];
  readonly advanced: boolean;
  readonly marks?: ((path: string) => TranslationKey | undefined) | undefined;
}): JSX.Element {
  const i18n = useI18n();
  return (
    <ul class="sk-files">
      <For each={props.files}>
        {(file) => (
          <li class="sk-file">
            <Icon name={isScriptPath(file.path) ? "file-code" : "file"} />
            <span class="sk-file-path">{file.path}</span>
            <Show when={props.marks?.(file.path)}>{(mark) => <Badge tone="success">{i18n.t(mark())}</Badge>}</Show>
            <Show when={isScriptPath(file.path)}>
              <Badge tone="warn">{i18n.t("skills.files.script")}</Badge>
            </Show>
            <span class="sk-file-meta cap">
              <Show when={props.advanced}>{`${file.mime} · `}</Show>
              {formatBytes(file.bytes, i18n.locale())}
            </span>
          </li>
        )}
      </For>
    </ul>
  );
}

export interface SkillDetailProps {
  readonly api: SkillApi;
  readonly skillId: string;
  readonly advanced: boolean;
  readonly onBack: () => void;
  readonly onEdit: (skill: Skill, current: SkillVersionDetail) => void;
  /** A skill sumiu (404). */
  readonly onGone: () => void;
}

type Confirm = { readonly kind: "restore"; readonly version: SkillVersion } | { readonly kind: "archive" };

export function SkillDetail(props: SkillDetailProps): JSX.Element {
  const i18n = useI18n();
  const ids = createUniqueId();
  const [skill, setSkill] = createSignal<Skill>();
  const [versions, setVersions] = createSignal<SkillVersion[]>([]);
  const [current, setCurrent] = createSignal<SkillVersionDetail>();
  const [selected, setSelected] = createSignal<SkillVersionDetail>();
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<{ readonly key: TranslationKey; readonly tone?: "danger" }>();
  const [confirm, setConfirm] = createSignal<Confirm>();

  async function load() {
    setLoading(true);
    try {
      const [fresh, list] = await Promise.all([props.api.get(props.skillId), props.api.versions(props.skillId)]);
      setSkill(fresh);
      setVersions(list);
      const currentId = fresh.currentVersion?.id;
      setCurrent(currentId === undefined ? undefined : await props.api.version(currentId));
      setSelected(undefined);
    } catch (cause) {
      const failure = skillFailure(cause);
      if (failure.kind === "notFound") {
        props.onGone();
        return;
      }
      setNotice({ key: failure.kind === "offline" ? "skills.errors.offline" : "skills.errors.load", tone: "danger" });
    } finally {
      setLoading(false);
    }
  }

  onSettled(() => {
    void load();
  });

  async function act(run: () => Promise<Skill>, done: TranslationKey) {
    if (busy()) return;
    setBusy(true);
    setNotice(undefined);
    try {
      await run();
      setConfirm(undefined);
      await load();
      setNotice({ key: done });
    } catch (cause) {
      setConfirm(undefined);
      const failure = skillFailure(cause);
      if (failure.kind === "conflict") {
        await load();
        setNotice({ key: "skills.errors.changed" });
      } else if (failure.kind === "notFound") props.onGone();
      else
        setNotice({ key: failure.kind === "offline" ? "skills.errors.offline" : "skills.errors.save", tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function select(version: SkillVersion) {
    if (selected()?.id === version.id) {
      setSelected(undefined);
      return;
    }
    try {
      setSelected(await props.api.version(version.id));
    } catch {
      setNotice({ key: "skills.errors.load", tone: "danger" });
    }
  }

  const stateKey = (version: SkillVersion): TranslationKey =>
    version.id === skill()?.currentVersion?.id
      ? "skills.versions.current"
      : (`skills.versions.state.${version.state}` as TranslationKey);
  const date = (iso: string) => new Date(iso).toLocaleString(i18n.locale(), { dateStyle: "short", timeStyle: "short" });
  const extraFields = createMemo(() =>
    Object.entries(current()?.frontmatter ?? {}).filter(([key]) => key !== "name" && key !== "description"),
  );
  const selectedChanges = createMemo(() => {
    const from = current();
    const to = selected();
    return from === undefined || to === undefined ? undefined : fileChanges(from, to);
  });
  const selectedVersion = createMemo(() => versions().find((version) => version.id === selected()?.id));
  const canRestore = createMemo(() => {
    const version = selectedVersion();
    return version !== undefined && version.state === "published" && version.id !== skill()?.currentVersion?.id;
  });

  const confirmText = createMemo(() => {
    const pending = confirm();
    const base = skill();
    if (pending === undefined || base === undefined) return undefined;
    if (pending.kind === "restore")
      return {
        title: i18n.t("skills.versions.restoreTitle", { number: pending.version.number }),
        body: i18n.t("skills.versions.restoreBody"),
        action: i18n.t("skills.versions.restoreConfirm"),
      };
    return base.archivedAt === undefined
      ? {
          title: i18n.t("skills.archiveTitle", { name: base.name }),
          body: i18n.t("skills.archiveBody"),
          action: i18n.t("skills.archive"),
        }
      : {
          title: i18n.t("skills.unarchiveTitle", { name: base.name }),
          body: i18n.t("skills.unarchiveBody"),
          action: i18n.t("skills.unarchive"),
        };
  });

  const confirmAction = (base: Skill) => {
    const pending = confirm();
    if (pending?.kind === "restore")
      void act(() => props.api.setCurrent(base, pending.version.id), "skills.versions.restored");
    else if (pending?.kind === "archive") {
      const archiving = base.archivedAt === undefined;
      void act(() => props.api.archive(base, archiving), archiving ? "skills.archivedDone" : "skills.unarchivedDone");
    }
  };

  return (
    <div class="sk-detail">
      <Button variant="ghost" size="sm" icon="arrow-left" onClick={() => props.onBack()}>
        {i18n.t("skills.back")}
      </Button>
      <Show when={notice()}>
        {(value) => (
          <div class={["notice", { danger: value().tone === "danger" }]} role={value().tone ? "alert" : "status"}>
            <Icon name={value().tone ? "alert-circle" : "info-circle"} />
            <span class="notice-text">{i18n.t(value().key)}</span>
          </div>
        )}
      </Show>
      <Show when={loading() && skill() === undefined}>
        <p class="cap" role="status">
          {i18n.t("skills.loading")}
        </p>
      </Show>
      <Show when={skill()}>
        {(item) => (
          <>
            <section class="card sk-card" aria-labelledby={`sk-title-${ids}`}>
              <div class="card-head">
                <Icon name="file-text" />
                <h2 id={`sk-title-${ids}`} class="sk-title">
                  {item().name}
                </h2>
                <Show when={item().archivedAt !== undefined}>
                  <Badge>{i18n.t("skills.archived")}</Badge>
                </Show>
                <span class="ap-head-spacer" />
                <Button
                  size="sm"
                  variant="secondary"
                  icon="pencil"
                  disabled={busy() || item().archivedAt !== undefined || current() === undefined}
                  onClick={() => {
                    const detail = current();
                    if (detail !== undefined) props.onEdit(item(), detail);
                  }}
                >
                  {i18n.t("skills.edit")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="archive"
                  disabled={busy()}
                  onClick={() => setConfirm({ kind: "archive" })}
                >
                  {item().archivedAt === undefined ? i18n.t("skills.archive") : i18n.t("skills.unarchive")}
                </Button>
              </div>
              <div class="card-body">
                <dl class="kv sk-kv">
                  <dt>{i18n.t("skills.detail.description")}</dt>
                  <dd>{item().description}</dd>
                  <dt>{i18n.t("skills.detail.source")}</dt>
                  <dd>
                    {i18n.t(`skills.source.${item().sourceKind}` as TranslationKey)}
                    <Show when={props.advanced && item().sourceRef}>
                      {(ref) => <span class="mono sk-ref"> · {ref()}</span>}
                    </Show>
                  </dd>
                  <dt>{i18n.t("skills.detail.version")}</dt>
                  <dd>
                    <Show when={item().currentVersion} fallback={i18n.t("skills.detail.noVersion")}>
                      {(version) => i18n.t("skills.versionShort", { number: version().number })}
                    </Show>
                  </dd>
                  <Show when={props.advanced}>
                    <dt>{i18n.t("skills.detail.id")}</dt>
                    <dd class="mono">{item().id}</dd>
                  </Show>
                </dl>
                <Show when={extraFields().length > 0}>
                  <div class="notice" role="note">
                    <Icon name="shield-check" />
                    <span class="notice-text">{i18n.t("skills.detail.extraFields")}</span>
                  </div>
                  <Show when={props.advanced}>
                    <dl class="kv sk-kv">
                      <For each={extraFields()}>
                        {(entry) => (
                          <>
                            <dt class="mono">{entry[0]}</dt>
                            <dd class="mono">{JSON.stringify(entry[1])}</dd>
                          </>
                        )}
                      </For>
                    </dl>
                  </Show>
                </Show>
                <Show when={current()}>
                  {(detail) => (
                    <>
                      <h3 class="sk-sub">{i18n.t("skills.detail.content")}</h3>
                      <SkillText text={detail().content} label={i18n.t("skills.detail.content")} />
                      <h3 class="sk-sub">{i18n.t("skills.files.title", { count: detail().files.length })}</h3>
                      <SkillFiles files={detail().files} advanced={props.advanced} />
                      <Show when={detail().files.some((file) => isScriptPath(file.path))}>
                        <p class="cap">{i18n.t("skills.files.scriptsNote")}</p>
                      </Show>
                    </>
                  )}
                </Show>
              </div>
            </section>

            <section class="sk-versions-section" aria-labelledby={`sk-versions-${ids}`}>
              <h3 id={`sk-versions-${ids}`} class="sk-sub">
                <Icon name="history" /> {i18n.t("skills.versions.title")}
              </h3>
              <ol class="sk-versions">
                <For each={versions()}>
                  {(version) => (
                    <li class={["sk-version", { "is-selected": selected()?.id === version.id }]}>
                      <div class="sk-version-head">
                        <b>{i18n.t("skills.versionLong", { number: version.number })}</b>
                        <Badge tone={version.id === item().currentVersion?.id ? "success" : "neutral"}>
                          {i18n.t(stateKey(version))}
                        </Badge>
                        <span class="cap">{date(version.createdAt)}</span>
                        <span class="cap">{i18n.t("skills.files.count", { count: version.files.length })}</span>
                        <Show when={props.advanced}>
                          <span class="cap mono">{version.id}</span>
                        </Show>
                        <span class="ap-head-spacer" />
                        <Show when={version.id !== item().currentVersion?.id && version.state !== "discarded"}>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon="git-compare"
                            aria-expanded={selected()?.id === version.id ? "true" : "false"}
                            onClick={() => void select(version)}
                          >
                            {selected()?.id === version.id
                              ? i18n.t("skills.versions.hideDiff")
                              : i18n.t("skills.versions.showDiff")}
                          </Button>
                        </Show>
                      </div>
                      <Show when={version.note}>{(text) => <p class="sk-version-note">{text()}</p>}</Show>
                    </li>
                  )}
                </For>
              </ol>
              <Show when={selected()}>
                {(chosen) => (
                  <div class="card sk-compare">
                    <div class="card-body">
                      <p class="cap">
                        {i18n.t("skills.diff.legend", {
                          from: item().currentVersion?.number ?? 0,
                          to: chosen().number,
                        })}
                      </p>
                      <SkillDiff
                        before={current()?.content ?? ""}
                        after={chosen().content}
                        label={i18n.t("skills.diff.label", { number: chosen().number })}
                      />
                      <Show when={selectedChanges()}>
                        {(changes) => (
                          <Show when={changes().added.length + changes().removed.length + changes().changed.length > 0}>
                            <ul class="sk-changes">
                              <For each={changes().added}>
                                {(path) => <li>{i18n.t("skills.diff.fileAdded", { path })}</li>}
                              </For>
                              <For each={changes().removed}>
                                {(path) => <li>{i18n.t("skills.diff.fileRemoved", { path })}</li>}
                              </For>
                              <For each={changes().changed}>
                                {(path) => <li>{i18n.t("skills.diff.fileChanged", { path })}</li>}
                              </For>
                            </ul>
                          </Show>
                        )}
                      </Show>
                      <Show when={canRestore()}>
                        <div class="card-actions">
                          <Button
                            variant="primary"
                            icon="arrow-back-up"
                            disabled={busy()}
                            onClick={() => {
                              const version = selectedVersion();
                              if (version !== undefined) setConfirm({ kind: "restore", version });
                            }}
                          >
                            {i18n.t("skills.versions.restore")}
                          </Button>
                        </div>
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
            </section>

            <Dialog
              open={confirmText() !== undefined}
              onOpenChange={(open) => {
                if (!open && !busy()) setConfirm(undefined);
              }}
              dismissible={!busy()}
              title={confirmText()?.title ?? ""}
              description={confirmText()?.body}
              actions={
                <>
                  <Button variant="secondary" disabled={busy()} onClick={() => setConfirm(undefined)}>
                    {i18n.t("skills.cancel")}
                  </Button>
                  <Button variant="primary" loading={busy()} onClick={() => confirmAction(item())}>
                    {confirmText()?.action}
                  </Button>
                </>
              }
            />
          </>
        )}
      </Show>
    </div>
  );
}
