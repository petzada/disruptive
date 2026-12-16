import { useI18n } from "@disruptive/i18n";
import { Button, Dialog, IconButton } from "@disruptive/ui";
import { createSignal, For, Show, useContext } from "solid-js";
import { useAde } from "../lib/ade/context.ts";
import { generateIdempotencyKey } from "../lib/bots/api.ts";
import { InboxContext } from "../lib/bots/conversation.ts";
import {
  canMerge,
  feedback,
  type Method,
  policy,
  type Review,
  type ReviewEvent,
  readOrigin,
  submitReview,
} from "../lib/diff/prReview.ts";
import type { DiffController } from "../lib/diff/store.ts";

export function PrReviewBar(props: { threadId: string; review: Review; controller: DiffController }) {
  const { t } = useI18n();
  const client = useAde().client;
  const inbox = useContext(InboxContext);
  const origin = readOrigin(props.threadId);
  const fromCard = new URLSearchParams(window.location.hash.split("?")[1]).get("pr") === "1";
  const matchesOrigin = () =>
    origin
      ? origin.prNumber === props.review.pr.number &&
        props.review.pr.url.toLowerCase() === `https://github.com/${origin.repo}/pull/${origin.prNumber}`.toLowerCase()
      : !fromCard;
  const [allowed, setAllowed] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [body, setBody] = createSignal("");
  const [send, setSend] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [pending, setPending] = createSignal<{ text: string; clientMessageId: string }>();
  const [confirm, setConfirm] = createSignal<string>();
  const [method, setMethod] = createSignal<Method>("squash");
  const [merged, setMerged] = createSignal(false);
  const pr = () => props.review.pr;
  const drafts = () => props.controller.state.comments;
  const locked = () => busy() || props.controller.state.refreshing;
  const refreshPolicy = async () => {
    const ok = matchesOrigin() && (await policy(origin, inbox?.api));
    setAllowed(ok);
    return ok;
  };
  void refreshPolicy();
  async function returnToBot(message = pending(), submitting = false) {
    if (!message || !origin) return;
    setBusy(true);
    try {
      if (!inbox) throw new Error("offline");
      await inbox.api.send(origin.conversationId, message);
      setPending(undefined);
      setNotice(t("prReview.delivered"));
    } catch {
      setNotice(t("prReview.deliveryFailed"));
    } finally {
      if (!submitting) setBusy(false);
    }
  }
  async function submit(event: ReviewEvent) {
    if (!client || locked()) return;
    const text = body().trim();
    const comments = [...drafts()];
    const relay = origin && matchesOrigin() && send() && event === "REQUEST_CHANGES";
    setBusy(true);
    setFailed(false);
    setNotice("");
    try {
      await submitReview(client, props.threadId, event, text, comments);
      setBody("");
      for (const c of comments) props.controller.removeComment(c.id);
      setNotice(t("prReview.sent"));
      if (relay) {
        const message = {
          text: feedback(text, comments, t("prReview.external", { number: pr().number })),
          clientMessageId: generateIdempotencyKey(),
        };
        setPending(message);
        setSend(false);
        await returnToBot(message, true);
      }
      await props.controller.load();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  async function merge() {
    const sha = confirm();
    if (!client || locked() || !sha || sha !== pr().headSha || !canMerge(props.review, allowed())) return;
    setBusy(true);
    setFailed(false);
    setNotice("");
    try {
      if (!(await refreshPolicy()) || sha !== pr().headSha || !canMerge(props.review, allowed())) return;
      await client.run((rpc) => rpc["pr.merge"]({ threadId: props.threadId, method: method(), expectedHeadSha: sha }));
      setMerged(true);
      setNotice(t("context.pr.state.merged"));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      setConfirm(undefined);
    }
  }
  const Checks = () => (
    <div class="rv-bar">
      <strong>{t("context.pr.checks")}</strong>
      <For each={props.review.checks} fallback={<span>{t("context.pr.ci.none")}</span>}>
        {(check) => (
          <span class="chip">
            {check.name} · {t(`context.pr.check.${check.status}`)}
          </span>
        )}
      </For>
    </div>
  );
  return (
    <section style={{ "overflow-wrap": "anywhere" }}>
      <div class="rv-bar">
        <strong>
          #{pr().number} {pr().title}
        </strong>
        <span class="chip">{t(`context.pr.state.${merged() ? "merged" : pr().draft ? "draft" : pr().state}`)}</span>
        <span class="rv-bar-spacer" />
        <IconButton
          icon="refresh"
          label={t("prReview.refresh")}
          disabled={locked()}
          onClick={() => {
            void refreshPolicy();
            void props.controller.load();
          }}
        />
      </div>
      <details style={{ "margin-bottom": "var(--space-3)" }}>
        <summary>
          {pr().author} · {t("prReview.details")}
        </summary>
        <p class="dcomment-text">{pr().body}</p>
        <For each={props.review.reviews}>
          {(r) => (
            <div class="dcomment">
              <strong>
                {r.author} · {t(`context.pr.review.${r.state}`)}
              </strong>
              <p class="dcomment-text">{r.body}</p>
            </div>
          )}
        </For>
      </details>
      <Checks />
      <Show when={!merged() && pr().state === "open"}>
        <div class="rv-bar">
          <textarea
            class="text area"
            rows={2}
            aria-label={t("prReview.summary")}
            placeholder={t("prReview.summary")}
            value={body()}
            disabled={locked()}
            onInput={(e) => setBody(e.currentTarget.value)}
          />
          <Show when={origin && matchesOrigin()}>
            <label>
              <input
                type="checkbox"
                checked={send()}
                disabled={locked() || !!pending()}
                onChange={(e) => setSend(e.currentTarget.checked)}
              />{" "}
              {t("prReview.relay")}
            </label>
          </Show>
          <Button
            size="sm"
            disabled={locked() || (!body().trim() && !drafts().length)}
            onClick={() => void submit("COMMENT")}
          >
            {t("prReview.comment", { count: drafts().length })}
          </Button>
          <Button size="sm" disabled={locked() || !body().trim()} onClick={() => void submit("REQUEST_CHANGES")}>
            {t("prReview.request")}
          </Button>
          <Button size="sm" variant="secondary" disabled={locked()} onClick={() => void submit("APPROVE")}>
            {t("prReview.approve")}
          </Button>
          <Button
            size="sm"
            disabled={locked() || !canMerge(props.review, allowed())}
            onClick={() => setConfirm(pr().headSha)}
          >
            {t("prReview.merge")}
          </Button>
          <Show when={!canMerge(props.review, allowed())}>
            <span class="cap">{t("prReview.blocked")}</span>
          </Show>
        </div>
      </Show>
      <Show when={failed()}>
        <p role="alert">{t("prReview.failed")}</p>
      </Show>
      <p role="status">{notice()}</p>
      <Show when={pending()}>
        <Button disabled={busy()} onClick={() => void returnToBot()}>
          {t("prReview.retry")}
        </Button>
      </Show>
      <Dialog
        open={!!confirm()}
        title={t("prReview.confirm", { number: pr().number })}
        dismissible={!busy()}
        onOpenChange={(open) => {
          if (!open && !busy()) setConfirm(undefined);
        }}
        actions={
          <>
            <Button variant="ghost" disabled={busy()} onClick={() => setConfirm(undefined)}>
              {t("diff.discardDialog.cancel")}
            </Button>
            <Button
              variant="danger"
              loading={busy()}
              disabled={locked() || confirm() !== pr().headSha || !canMerge(props.review, allowed())}
              onClick={() => void merge()}
            >
              {t("prReview.merge")}
            </Button>
          </>
        }
      >
        <p>
          {pr().branch} → {pr().baseBranch}
        </p>
        <code>{confirm()}</code>
        <Checks />
        <label>
          {t("prReview.method.label")}{" "}
          <select
            class="text"
            disabled={busy()}
            value={method()}
            onChange={(e) => setMethod(e.currentTarget.value as Method)}
          >
            <For each={["squash", "merge", "rebase"] as const}>
              {(m) => <option value={m}>{t(`prReview.method.${m}`)}</option>}
            </For>
          </select>
        </label>
      </Dialog>
    </section>
  );
}
