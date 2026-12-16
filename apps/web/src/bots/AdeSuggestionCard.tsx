import type { AdeSuggestion } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Icon } from "@disruptive/ui";
import { createSignal, Show, useContext } from "solid-js";
import { useAde } from "../lib/ade/context.ts";
import { InboxContext } from "../lib/bots/conversation.ts";
import { githubLink, openSuggestion, rememberOrigin } from "../lib/diff/prReview.ts";
import { addProjectApi } from "../lib/projects/add.ts";
import { useProjects } from "../lib/projects/store.ts";
import { settingsPath } from "../settings/sections.ts";
import { CloneDialog } from "../shell/sidebar/add/CloneDialog.tsx";

function OpenReview(props: { card: AdeSuggestion }) {
  const { t } = useI18n();
  const navigate = (path: string) => {
    window.location.hash = path;
  };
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
      navigate(`/thread/${encodeURIComponent(threadId)}?review=1&pr=1`);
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
            onConnect={() => navigate(settingsPath("github"))}
            onCloned={() => void open()}
          />
        )}
      </Show>
    </>
  );
}

export function AdeSuggestionCard(props: { card: AdeSuggestion; pwa: boolean }) {
  const { t } = useI18n();
  return (
    <article class="card" style={{ "overflow-wrap": "anywhere" }}>
      <div class="card-head">
        <Icon name="git-branch" />
        <strong>{t("prReview.open")}</strong>
      </div>
      <div class="card-body" style={{ display: "grid", gap: "var(--space-2)" }}>
        <strong>{props.card.title}</strong>
        <Show when={githubLink(props.card)}>
          {(href) => (
            <a href={href()} target="_blank" rel="noopener noreferrer">
              {props.card.repo}
              <Show when={props.card.prNumber}> #{props.card.prNumber}</Show>
            </a>
          )}
        </Show>
        <code>{props.card.branch}</code>
        <p>{props.card.summary}</p>
        <Show when={props.pwa}>
          <p>{t("prReview.desktop")}</p>
        </Show>
        <Show when={!props.pwa && props.card.kind === "pr" && props.card.prNumber}>
          <OpenReview card={props.card} />
        </Show>
      </div>
    </article>
  );
}
