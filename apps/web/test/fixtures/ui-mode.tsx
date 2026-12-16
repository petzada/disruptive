import type { BotProject, Routine } from "@disruptive/contracts";
import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { createSignal } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { ToolsHub } from "../../src/bots/ToolsHubPage.tsx";
import type { AdeStatus } from "../../src/lib/ade/context.ts";
import { type createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import { BotProjectsProvider, createBotProjectsController } from "../../src/lib/bots/projects.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import {
  createUiMode,
  UI_MODE_STORAGE_KEY,
  type UiMode,
  type UiModeController,
  UiModeProvider,
  type UiModeRemote,
  useUiMode,
} from "../../src/lib/prefs/uiMode.ts";
import { SimpleModeHint, UiModeSwitch } from "../../src/shell/UiModeSwitch.tsx";

/** A grade de Ferramentas com o modo, as rotinas e os projetos dados. */
export function mountTools(
  options: {
    readonly mode?: UiMode;
    readonly routines?: readonly Routine[] | Error;
    readonly projects?: readonly BotProject[];
    readonly locale?: Locale;
  } = {},
) {
  const uiMode = createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: options.mode ?? "simple" }) });
  const visited: string[] = [];
  const routines = options.routines;
  const inbox =
    routines === undefined
      ? null
      : ({
          api: {
            routines: {
              list: async () => {
                if (routines instanceof Error) throw routines;
                return routines;
              },
            },
          },
        } as unknown as ReturnType<typeof createInbox>);
  const projects = createBotProjectsController({ api: undefined, initialItems: options.projects ?? [] });
  const view = mount(() => (
    <I18nProvider i18n={createI18n({ locale: options.locale ?? "pt-BR" })}>
      <UiModeProvider controller={uiMode}>
        <InboxContext value={inbox}>
          <BotProjectsProvider controller={projects}>
            <ToolsHub navigate={(path) => visited.push(path)} />
          </BotProjectsProvider>
        </InboxContext>
      </UiModeProvider>
    </I18nProvider>
  ));
  return { ...view, uiMode, visited };
}

/** O provider ligado a uma conexão que o teste controla, com o seletor e a dica do modo simples. */
export function mountProvider(remote: UiModeRemote, initial: UiMode = "simple") {
  const store = memoryStore({ [UI_MODE_STORAGE_KEY]: initial });
  const controller: UiModeController = createUiMode({ store, remote });
  const [connection, setConnection] = createSignal<AdeStatus>("connecting");
  function Probe() {
    const uiMode = useUiMode();
    return <output data-mode={uiMode.mode()}>{uiMode.mode()}</output>;
  }
  const view = mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <UiModeProvider controller={controller} connection={connection}>
        <UiModeSwitch />
        <SimpleModeHint text="dica do modo simples" />
        <Probe />
      </UiModeProvider>
    </I18nProvider>
  ));
  return { ...view, store, controller, setConnection };
}
