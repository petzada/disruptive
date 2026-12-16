import type { AdeSuggestion } from "@disruptive/contracts";
import { I18nProvider } from "@disruptive/i18n";
import * as Effect from "effect/Effect";
import { Show } from "solid-js";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { AdeSuggestionCard, ReviewActionContext } from "../../src/bots/AdeSuggestionCard.tsx";
import { OpenReview } from "../../src/bots/OpenReview.tsx";
import { DiffView } from "../../src/diff/DiffView.tsx";
import { PrReviewBar } from "../../src/diff/PrReviewBar.tsx";
import { type Ade, AdeContext } from "../../src/lib/ade/context.ts";
import type { BotsApi } from "../../src/lib/bots/api.ts";
import { createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import { type Review, rememberOrigin } from "../../src/lib/diff/prReview.ts";
import type { DiffController } from "../../src/lib/diff/store.ts";
import { type Projects, ProjectsContext } from "../../src/lib/projects/store.ts";

export const card: AdeSuggestion = {
  kind: "pr",
  repo: "org/repo",
  prNumber: 7,
  branch: "fix",
  id: "s",
  botId: "bot",
  conversationId: "dm",
  projectId: "p",
  createdAt: "",
  summary: "<img>",
  title: "<script>",
  url: "javascript:alert(1)",
};
export const review: Review = {
  pr: {
    number: 7,
    branch: "fix",
    baseBranch: "main",
    headSha: "a".repeat(40),
    draft: false,
    state: "open",
    title: "<img>",
    author: "dev",
    body: "<script>",
    url: "https://github.com/org/repo/pull/7",
    mergeable: true,
    mergeableState: "clean",
  },
  checks: [{ kind: "status", name: "CI", status: "passed" }],
  reviews: [],
  threads: [],
  files: [],
};
export function screen(mode: "desktop" | "pwa" | "bar" | "diff", allowed = true, missing = false) {
  let headSha = review.pr.headSha;
  let cloned = false;
  let permitted = allowed;
  const calls: { method: string; payload: unknown }[] = [];
  const client = {
    client: Effect.never,
    state: { subscribe: () => () => {}, get: () => "open" },
    run: async (fn: (rpc: object) => unknown) =>
      fn(
        new Proxy(
          {},
          {
            get: (_, method: string) => (payload: unknown) => {
              calls.push({ method, payload });
              if (method === "pr.getReview")
                return {
                  ...review,
                  pr: { ...review.pr, headSha },
                  files: ["a.ts", "b.ts"].map((path) => ({
                    path,
                    status: "M",
                    additions: 1,
                    deletions: 1,
                    binary: false,
                    patch: "@@ -1 +1 @@\n-old\n+new",
                  })),
                  threads: [
                    {
                      id: 1,
                      path: "a.ts",
                      side: "RIGHT",
                      line: 1,
                      comments: [{ id: 1, author: "dev", body: "<img>", createdAt: "" }],
                    },
                  ],
                };
              if (method === "pr.openForReview" && missing && !cloned) throw { _tag: "RepoNotCloned" };
              if (method === "project.clone") cloned = true;
              if (method === "project.defaults") return { cloneDir: "C:\\Users\\dev\\repo" };
              if (method === "github.listRepos") return [];
              return { thread: { id: "t" } };
            },
          },
        ),
      ),
  };
  const inbox = createInbox(
    {
      permissions: async () => ({ allowMerge: permitted }),
      markOpened: async (id: string) => {
        calls.push({ method: "opened", payload: id });
      },
      send: async (id: string, payload: unknown) => {
        calls.push({ method: id, payload });
      },
    } as unknown as BotsApi,
    () => true,
    () => {},
  );
  const controller = {
    state: { comments: [{ id: "1", path: "a.ts", side: "old", end: 3, text: "ajuste" }] },
    removeComment: () => {},
    load: async () => {},
  } as unknown as DiffController;
  if (mode === "bar" || mode === "diff") rememberOrigin("t", card);
  const view = mount(() => (
    <I18nProvider locale="pt-BR">
      <AdeContext value={{ client } as unknown as Ade}>
        <ProjectsContext value={{ state: { threads: {} }, onCloneProgress: () => () => {} } as unknown as Projects}>
          <InboxContext value={inbox}>
            <ReviewActionContext
              value={(item) => (
                <OpenReview
                  card={item}
                  navigate={(path) => {
                    window.location.hash = path;
                  }}
                />
              )}
            >
              <Show
                when={mode !== "diff"}
                fallback={<DiffView threadId="t" onBack={() => calls.push({ method: "back", payload: null })} />}
              >
                <Show when={mode === "bar"} fallback={<AdeSuggestionCard pwa={mode === "pwa"} card={card} />}>
                  <PrReviewBar review={review} controller={controller} threadId="t" />
                </Show>
              </Show>
            </ReviewActionContext>
          </InboxContext>
        </ProjectsContext>
      </AdeContext>
    </I18nProvider>
  ));
  return {
    ...view,
    calls,
    push: () => {
      headSha = "b".repeat(40);
    },
    revoke: () => {
      permitted = false;
    },
  };
}
