import type { Routine, RoutineDraft, RoutineProposal } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button } from "@disruptive/ui";
import { createMemo, createSignal, Show } from "solid-js";
import { type BotsApi, generateIdempotencyKey } from "../lib/bots/api.ts";
import { type CopySecret, invalid } from "../lib/bots/routines.ts";
import { DecidedLine, decidedMeta, useDecidedFocus } from "./DecidedLine.tsx";
import { actions, RoutineEditor, RoutineSummary, stack, useLabels, WebhookCopy } from "./RoutineEditor.tsx";

export function RoutineProposalCard(props: {
  proposal: RoutineProposal;
  offline: boolean;
  api: NonNullable<BotsApi["routines"]>;
  /** Called with the new state once the server took the decision (Decisões keeps its list in sync). */
  onDecided?: (state: "accepted" | "rejected") => void;
  /** State known from elsewhere (an event, Decisões), newer than `proposal.state`. */
  state?: string | undefined;
  /** In the DM, a decided proposal shrinks to one line with no action (#359). */
  compact?: boolean | undefined;
}) {
  const t = useLabels();
  const i18n = useI18n();
  const [editing, edit] = createSignal(false),
    [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal(false);
  const [result, setResult] = createSignal<{ routine: Routine | undefined; copy: CopySecret | undefined }>();
  let attempt: { body: string; key: string } | undefined;
  const state = createMemo(() => {
    const local = result();
    if (local !== undefined) return local.routine ? "accepted" : "rejected";
    if (props.proposal.state !== "pending") return props.proposal.state;
    return props.state ?? "pending";
  });
  const focusRef = useDecidedFocus(() => state() === "pending");
  async function decide(decision: "accept" | "reject", draft?: RoutineDraft) {
    if (busy() || props.offline || result() || state() !== "pending") return;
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
  const meta = () => {
    const current = state();
    const label =
      current === "accepted"
        ? t("accepted")
        : current === "rejected"
          ? t("rejected")
          : i18n.t("decisions.state.expired");
    return decidedMeta(i18n, label, props.proposal.decidedAt);
  };
  const compact = () => props.compact === true && state() !== "pending";
  return (
    <article
      class={["card", { resolved: compact(), done: compact() && state() === "accepted" }]}
      ref={focusRef}
      tabindex={-1}
      data-routine-proposal-id={props.proposal.id}
      data-proposal-state={state()}
    >
      <Show
        when={compact()}
        fallback={
          <>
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
                        <Button
                          variant="ghost"
                          disabled={busy() || props.offline}
                          onClick={() => void decide("reject")}
                        >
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
          </>
        }
      >
        <DecidedLine
          icon={state() === "accepted" ? "circle-check" : state() === "expired" ? "clock-x" : "circle-x"}
          kind={t("proposal")}
          summary={props.proposal.draft.name}
          meta={meta()}
        >
          <RoutineSummary draft={props.proposal.draft} />
        </DecidedLine>
        <Show when={result()?.routine}>
          {(r) => (
            <div class="card-body">
              <WebhookCopy
                routine={r()}
                copy={result()?.copy}
                onCopied={() => setResult({ routine: r(), copy: undefined })}
              />
            </div>
          )}
        </Show>
      </Show>
    </article>
  );
}
