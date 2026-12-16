import type { AdeSuggestion } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createContext, Show, useContext } from "solid-js";
import { githubLink } from "../lib/diff/prReview.ts";

// Só a rota desktop fornece a ação, mantendo o cliente nativo fora do pacote do PWA.
export const ReviewActionContext = createContext<((card: AdeSuggestion) => JSX.Element) | null>(null);

export function AdeSuggestionCard(props: { card: AdeSuggestion; pwa: boolean }) {
  const action = useContext(ReviewActionContext);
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
        <Show when={!props.pwa && props.card.kind === "pr" && props.card.prNumber}>{action?.(props.card)}</Show>
      </div>
    </article>
  );
}
