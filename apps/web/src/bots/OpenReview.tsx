import type { AdeSuggestion } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button } from "@disruptive/ui";
import { createSignal, Show, useContext } from "solid-js";
import { useAde } from "../lib/ade/context.ts";
import { InboxContext } from "../lib/bots/conversation.ts";
import { openSuggestion, rememberOrigin } from "../lib/diff/prReview.ts";
import { addProjectApi } from "../lib/projects/add.ts";
import { useProjects } from "../lib/projects/store.ts";
import { settingsPath } from "../settings/sections.ts";
import { CloneDialog } from "../shell/sidebar/add/CloneDialog.tsx";

export function OpenReview(props: { card: AdeSuggestion; navigate: (path: string) => void }) {
  const { t } = useI18n();

  const inbox = useContext(InboxContext);
  const client = useAde().client;
  const projects = useProjects();
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [clone, setClone] = createSignal(false);
  async function open() {
    if (!client || busy()) return;
    setBusy(true);
    setFailed(false);
    try {
      const card = props.card;
      const threadId = await openSuggestion(client, card);
      if (!threadId) {
        setClone(true);
        return;
      }
      rememberOrigin(threadId, card);
      void inbox?.api.markOpened(card.id).catch(() => undefined);
      props.navigate(`/thread/${encodeURIComponent(threadId)}?review=1&pr=1`);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button disabled={!client} loading={busy()} onClick={() => void open()}>
        {t("prReview.open")}
      </Button>
      <Show when={failed()}>
        <p role="alert">{t("prReview.failed")}</p>
      </Show>
      <Show when={clone() && client}>
        {(current) => (
          <CloneDialog
            open
            initialRepo={props.card.repo}
            api={addProjectApi(current(), projects.onCloneProgress)}
            onClose={() => setClone(false)}
            onConnect={() => props.navigate(settingsPath("github"))}
            onCloned={() => void open()}
          />
        )}
      </Show>
    </>
  );
}
