import type { GitHubIssue, GitHubIssueSummary } from "@disruptive/contracts";
import { I18nProvider } from "@disruptive/i18n";
import { createSignal } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { type IssuePage, IssuePicker } from "../../src/issues/IssuePicker.tsx";
import { createIssueDraft, threadCreateInput } from "../../src/issues/issueDraft.tsx";
import { partsToDraft } from "../../src/lib/composer/draft.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import { Composer } from "../../src/thread/Composer.tsx";

export const summary = (number: number, over: Partial<GitHubIssueSummary> = {}): GitHubIssueSummary => ({
  number,
  title: `Issue ${number}`,
  url: `https://github.com/petzada/disruptive/issues/${number}`,
  labels: ["m1"],
  author: "marcio",
  comments: 0,
  updatedAt: "2026-12-01T00:00:00Z",
  ...over,
});

/** The picker, open, over a `load` the test controls; records every call and pick. */
export function mountPicker(load: (query: string, page: number) => Promise<IssuePage>) {
  const [open, setOpen] = createSignal(true);
  const calls: { query: string; page: number }[] = [];
  const picked: GitHubIssueSummary[] = [];
  let connected = 0;
  const mounted = mount(() => (
    <I18nProvider locale="pt-BR">
      <IssuePicker
        open={open()}
        onOpenChange={setOpen}
        projectName="disruptive"
        debounceMs={5}
        load={(query, page) => {
          calls.push({ query, page });
          return load(query, page);
        }}
        onPick={(issue) => picked.push(issue)}
        onConnect={() => {
          connected++;
        }}
      />
    </I18nProvider>
  ));
  return { ...mounted, calls, picked, open, connected: () => connected };
}

/** What the new-thread page does with `?issue=<n>`: the draft fills the composer; sending creates the thread. */
export function mountIssueComposer(getIssue: (projectId: string, number: number) => Promise<GitHubIssue>) {
  const created: ReturnType<typeof threadCreateInput>[] = [];
  const View = () => {
    const draft = createIssueDraft({ projectId: () => "p1", number: () => 54, load: () => getIssue });
    const linked = () => (draft.status === "ready" ? draft.issue : undefined);
    return (
      <Composer
        scope={{ newInProject: "p1" }}
        store={memoryStore()}
        placeholder="Mensagem"
        initialText={linked()?.message}
        onSend={async (parts) => {
          created.push(threadCreateInput("p1", partsToDraft(parts).text, linked()));
          return true;
        }}
      />
    );
  };
  const mounted = mount(() => (
    <I18nProvider locale="pt-BR">
      <View />
    </I18nProvider>
  ));
  return { ...mounted, created };
}
