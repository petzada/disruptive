import type {
  BuiltinCommand,
  MessageDelivery,
  Part,
  QueuedMessage,
  QueuePauseReason,
  SlashCommand,
  WorkspaceEntry,
} from "@disruptive/contracts";
import { I18nProvider } from "@disruptive/i18n";
import { createSignal } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import type { AttachmentApi } from "../../src/lib/composer/attachments.ts";
import type { DraftScope } from "../../src/lib/composer/drafts.ts";
import type { KeyValueStore } from "../../src/lib/prefs/storage.ts";
import { Composer } from "../../src/thread/Composer.tsx";
import { QueueList } from "../../src/thread/QueueList.tsx";

export interface Sent {
  readonly parts: Part[];
  readonly delivery: MessageDelivery;
  readonly option?: string | undefined;
}

/** The composer over a fake worktree, recording what it sends and what it searches. */
export function mountComposer(options: {
  store: KeyValueStore;
  scope?: DraftScope;
  busy?: boolean;
  files?: ReadonlyArray<WorkspaceEntry>;
  accept?: boolean;
  attachments?: AttachmentApi;
  /** The `/` list (`commands.list`); a function to control when (or whether) it answers. */
  commands?: ReadonlyArray<SlashCommand> | (() => Promise<ReadonlyArray<SlashCommand>>);
  /** Built-ins with an action here (each records its name in `ran`). Default: all but `clear`. */
  builtins?: ReadonlyArray<BuiltinCommand>;
}) {
  const sent: Sent[] = [];
  const searches: string[] = [];
  const ran: string[] = [];
  let commandLoads = 0;
  const commandsOption = options.commands;
  const commands =
    commandsOption === undefined
      ? undefined
      : () => {
          commandLoads++;
          return typeof commandsOption === "function" ? commandsOption() : Promise.resolve(commandsOption);
        };
  const builtinActions: Partial<Record<BuiltinCommand, () => void>> = {};
  for (const name of options.builtins ?? (["compact", "model", "permissions", "review"] as const))
    builtinActions[name] = () => ran.push(name);
  const [busy, setBusy] = createSignal(options.busy ?? false);
  const files = options.files ?? [];
  const search = async (query: string) => {
    searches.push(query);
    return files.filter((entry) => entry.path.includes(query));
  };
  const mounted = mount(() => (
    <I18nProvider locale="pt-BR">
      <Composer
        scope={options.scope ?? { threadId: "t1" }}
        store={options.store}
        placeholder="Mensagem"
        busy={busy()}
        search={search}
        attachments={options.attachments}
        commands={commands}
        builtinActions={builtinActions}
        onStop={() => {}}
        sendOptions={[{ id: "folder", label: "Trabalhar na pasta atual" }]}
        onSend={async (parts, delivery, option) => {
          sent.push({ parts, delivery, option });
          return options.accept ?? true;
        }}
      />
    </I18nProvider>
  ));
  const input = mounted.root.querySelector("textarea") as HTMLTextAreaElement;
  return { ...mounted, input, sent, searches, setBusy, ran, commandLoads: () => commandLoads };
}

export interface QueueCall {
  readonly action: string;
  readonly queuedId?: string;
  readonly parts?: ReadonlyArray<Part>;
}

export function mountQueue(queue: QueuedMessage[], paused: QueuePauseReason | undefined) {
  const calls: QueueCall[] = [];
  const record = (action: string, queuedId?: string, parts?: ReadonlyArray<Part>) => {
    calls.push({ action, ...(queuedId === undefined ? {} : { queuedId }), ...(parts === undefined ? {} : { parts }) });
    return Promise.resolve(true);
  };
  const mounted = mount(() => (
    <I18nProvider locale="pt-BR">
      <QueueList
        queue={queue}
        paused={paused}
        actions={{
          edit: (id, parts) => record("edit", id, parts),
          remove: (id) => record("remove", id),
          sendNow: (id) => record("sendNow", id),
          pause: () => record("pause"),
          resume: () => record("resume"),
        }}
      />
    </I18nProvider>
  ));
  return { ...mounted, calls };
}
