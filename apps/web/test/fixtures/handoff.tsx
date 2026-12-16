import type { BotsApiRequest } from "@disruptive/desktop";
import { I18nProvider } from "@disruptive/i18n";
import { createSignal, Show } from "solid-js";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { createBotsApi } from "../../src/lib/bots/api.ts";
import { createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import { buildTimeline } from "../../src/lib/thread/timeline.ts";
import { Composer } from "../../src/thread/Composer.tsx";
import { HandoffDialog } from "../../src/thread/HandoffDialog.tsx";
import { MarkerLine } from "../../src/thread/Messages.tsx";

export const botId = crypto.randomUUID(),
  projectId = crypto.randomUUID(),
  handoffId = crypto.randomUUID(),
  conversationId = crypto.randomUUID(),
  messageId = crypto.randomUUID();
const summary = { objective: "Corrigir", done: "Análise", remaining: "Testar" };
const createdAt = "2026-12-01T10:00:00Z";
export function fixture(fail = false, failMarker = false) {
  const requests: BotsApiRequest[] = [],
    pushes: unknown[] = [],
    records: string[][] = [];
  const project = {
    id: projectId,
    name: "Loja",
    description: "",
    context: "",
    personal: false,
    botIds: [botId],
    repos: [{ id: crypto.randomUUID(), repo: "org/loja", createdAt }],
    updatedAt: createdAt,
  };
  const api = createBotsApi(async (request) => {
    requests.push(request);
    if (request.path === "/projects")
      return {
        status: 200,
        body: {
          items: [{ ...project, id: crypto.randomUUID(), name: "Pessoal", personal: true, repos: [] }, project],
          nextCursor: null,
        },
      };
    if (request.path === `/handoffs/${handoffId}`)
      return {
        status: 200,
        body: {
          id: handoffId,
          botId,
          projectId,
          conversationId,
          messageId,
          createdAt,
          sourceThreadId: "t",
          summary,
          files: [],
        },
      };
    if (request.path.endsWith("/dm")) return { status: 200, body: { conversationId, projectId } };
    if (request.path.includes("/messages?"))
      return {
        status: 200,
        body: {
          items: [
            {
              id: messageId,
              role: "owner",
              conversationId,
              createdAt,
              text: "[Passar caso]\nRepositório: org/loja\nBranch: dsr/teste\n\nObjetivo:\nCorrigir\n\nFeito:\nAnálise\n\nFalta:\nTestar\n\nArquivos:\n- src/a.ts (snippet)\n\n--- src/a.ts ---\n<script>",
            },
          ],
          nextCursor: null,
        },
      };
    if (fail) {
      fail = false;
      throw new Error();
    }
    return { status: 202, body: { handoffId, conversationId, messageId, runId: crypto.randomUUID() } };
  });
  const inbox = createInbox(
    api,
    () => true,
    () => {},
  );
  const local = {
    prepare: async () => ({
      threadId: "t",
      repo: "org/loja",
      branch: "dsr/teste",
      dirty: true,
      unpushedCommits: 2,
      summary,
      generatedBy: "fallback" as const,
      suggestedFiles: ["src/a.ts", ".env", "../x", "private.key", "C:\\Users\\dev\\repo"].map((path) => ({
        path,
        sizeBytes: 5,
        selected: true,
      })),
    }),
    read: async (paths: string[]) => ({
      files: paths.map((path) => ({ path, excerpt: "teste", sha256: "a".repeat(64) })),
    }),
    push: async (input: unknown) => {
      pushes.push(input);
      return { pushed: true as const, branch: "dsr/teste", commitSha: "a".repeat(40) };
    },
    record: async (...args: string[]) => {
      records.push(args);
      if (failMarker) {
        failMarker = false;
        throw new Error();
      }
      return { messageId };
    },
  };
  const [open, setOpen] = createSignal(false);
  const marker = buildTimeline(
    [
      {
        role: "system",
        threadId: "t",
        createdAt,
        id: "m",
        parts: [{ type: "marker", kind: "handed-off", botName: "QA", projectName: "Loja", handoffId }],
      },
    ],
    undefined,
  )[0];
  if (marker?.kind !== "marker") throw new Error();
  const view = mount(() => (
    <I18nProvider locale="pt-BR">
      <InboxContext value={inbox}>
        <MarkerLine marker={marker.marker} at={marker.at} handoff={marker.handoff} />
        <Composer
          scope={{ threadId: "t" }}
          placeholder=""
          onHandoff={() => setOpen(true)}
          onSend={async () => false}
          search={async () => []}
        />
        <Show when={open()}>
          <HandoffDialog
            local={local}
            api={api}
            online
            bots={[{ id: botId, name: "QA" }]}
            onClose={() => setOpen(false)}
            onSent={() => setOpen(false)}
          />
        </Show>
      </InboxContext>
    </I18nProvider>
  ));
  return { ...view, inbox, requests, pushes, records, show: () => setOpen(true) };
}
