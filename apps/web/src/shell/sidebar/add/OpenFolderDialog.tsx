/**
 * "Abrir pasta" outside the desktop (web dev): the browser has no folder picker that gives a path,
 * so the path is typed. Enter adds; the error shows under the field and the dialog stays open.
 */
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Dialog, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createEffect, createSignal } from "solid-js";

import type { Failure } from "../../../lib/projects/store.ts";

export interface OpenFolderDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** `project.addFolder` and the notice. Resolves with the failure, if any. */
  readonly add: (path: string) => Promise<Failure | undefined>;
}

export function OpenFolderDialog(props: OpenFolderDialogProps): JSX.Element {
  const i18n = useI18n();
  const [path, setPath] = createSignal("");
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [busy, setBusy] = createSignal(false);
  let input: HTMLInputElement | undefined;

  createEffect(
    () => props.open,
    (open) => {
      if (!open) return;
      const timer = setTimeout(() => input?.focus(), 50);
      return () => clearTimeout(timer);
    },
  );

  /** Clears and closes. Writes are read back only after a flush (Solid 2), so no state check here. */
  const finish = () => {
    setPath("");
    setError(undefined);
    props.onClose();
  };

  const close = () => {
    if (!busy()) finish();
  };

  const submit = async () => {
    const value = path().trim();
    if (value === "") {
      setError(i18n.t("addProject.openFolder.required"));
      return;
    }
    setBusy(true);
    const failure = await props.add(value);
    setBusy(false);
    if (failure === undefined) finish();
    else setError(i18n.t(failure.key as TranslationKey, failure.vars));
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      dismissible={!busy()}
      class="add-dialog"
      title={i18n.t("addProject.openFolder.title")}
      description={i18n.t("addProject.openFolder.description")}
      actions={
        <>
          <Button disabled={busy()} onClick={close}>
            {i18n.t("addProject.openFolder.cancel")}
          </Button>
          <Button variant="primary" loading={busy()} onClick={() => void submit()}>
            {i18n.t("addProject.openFolder.confirm")}
          </Button>
        </>
      }
    >
      <form
        class="add-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Input
          ref={(element: HTMLInputElement) => {
            input = element;
          }}
          class="add-path"
          mono
          label={i18n.t("addProject.openFolder.pathLabel")}
          placeholder={i18n.t("addProject.openFolder.pathPlaceholder")}
          value={path()}
          error={error()}
          autocomplete="off"
          spellcheck={false}
          onInput={(event) => {
            setPath(event.currentTarget.value);
            setError(undefined);
          }}
        />
      </form>
    </Dialog>
  );
}
