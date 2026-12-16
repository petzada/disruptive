import type { Routine, RoutineDraft, RoutineProposal } from "@disruptive/contracts";
import { Button } from "@disruptive/ui";
import { createSignal, Show } from "solid-js";
import { type BotsApi, generateIdempotencyKey } from "../lib/bots/api.ts";
import { type CopySecret, invalid } from "../lib/bots/routines.ts";
import { actions, RoutineEditor, RoutineSummary, stack, useLabels, WebhookCopy } from "./RoutineEditor.tsx";

export function RoutineProposalCard(props: {
  proposal: RoutineProposal;
  offline: boolean;
  api: NonNullable<BotsApi["routines"]>;
  /** Called with the new state once the server took the decision (Decisões keeps its list in sync). */
  onDecided?: (state: "accepted" | "rejected") => void;
}) {
  const t = useLabels();
  const [editing, edit] = createSignal(false),
    [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal(false);
  const [result, setResult] = createSignal<{ routine: Routine | undefined; copy: CopySecret | undefined }>();
  let attempt: { body: string; key: string } | undefined;
  async function decide(decision: "accept" | "reject", draft?: RoutineDraft) {
    if (busy() || props.offline || result() || props.proposal.state !== "pending") return;
    const body = JSON.stringify([props.proposal.version, decision, draft]);
    if (attempt?.body !== body) attempt = { body, key: generateIdempotencyKey() };
    setBusy(true);
    setError(false);
    try {
      const { routine, copy } = await props.api.decide(props.proposal, decision, attempt.key, draft);
      setResult({ routine, copy });
      props.onDecided?.(decision === "accept" ? "accepted" : "rejected");
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <article class="card">
      <div class="card-head">{t("proposal")}</div>
      <div class="card-body" style={stack}>
        <span class="cap">{t("proposedBy")}</span>
        <span class="cap">{t("delivery")}</span>
        <Show
          when={!result()}
          fallback={
            <div role="status">
              {t(result()?.routine ? "accepted" : "rejected")}
              <Show when={result()?.routine}>
                {(r) => (
                  <WebhookCopy
                    routine={r()}
                    copy={result()?.copy}
                    onCopied={() => setResult({ routine: r(), copy: undefined })}
                  />
                )}
              </Show>
            </div>
          }
        >
          <Show
            when={editing()}
            fallback={
              <>
                <RoutineSummary draft={props.proposal.draft} />
                <div style={actions}>
                  <Button
                    variant="primary"
                    disabled={busy() || props.offline || !!invalid(props.proposal.draft)}
                    onClick={() => void decide("accept")}
                  >
                    {t("accept")}
                  </Button>
                  <Button variant="secondary" disabled={busy()} onClick={() => edit(true)}>
                    {t("edit")}
                  </Button>
                  <Button variant="ghost" disabled={busy() || props.offline} onClick={() => void decide("reject")}>
                    {t("reject")}
                  </Button>
                </div>
              </>
            }
          >
            <RoutineEditor
              initial={props.proposal.draft}
              busy={busy() || props.offline}
              accept
              onSave={(d) => void decide("accept", d)}
              onCancel={() => edit(false)}
            />
          </Show>
        </Show>
        <Show when={error()}>
          <span role="alert">{t("error")}</span>
        </Show>
      </div>
    </article>
  );
}
