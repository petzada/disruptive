import type { RoutineDraft, RoutineProposal } from "@disruptive/contracts";
import type { BotsApiRequest, BotsApiResponse } from "@disruptive/desktop";
import { createI18n, I18nProvider } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { RoutineEditor } from "../../src/bots/RoutineEditor.tsx";
import { RoutineProposalCard } from "../../src/bots/RoutineProposalCard.tsx";
import { RoutinesPage } from "../../src/bots/RoutinesPage.tsx";
import { createBotsApi } from "../../src/lib/bots/api.ts";
import { createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import { BotsContext } from "../../src/lib/bots/store.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import { createUiMode, UI_MODE_STORAGE_KEY, type UiMode, UiModeProvider } from "../../src/lib/prefs/uiMode.ts";

export const BOT = "11111111-1111-4111-8111-111111111111";
export const PROJECT = "33333333-3333-4333-8333-333333333333";
export const DM = "44444444-4444-4444-8444-444444444444";
type Transport = (request: BotsApiRequest) => Promise<BotsApiResponse>;
const bots = { state: { origin: "https://vps.example.test" } } as never;
const project = {
  id: PROJECT,
  name: "Projeto de teste",
  description: "",
  context: "",
  personal: false,
  botIds: [BOT],
  repos: [],
  updatedAt: "2026-12-15T10:00:00.000Z",
};

/** A tela de rotinas com o modo dado (Avançado por padrão: mostra webhook e segredo). */
export function mountRoutines(transport: Transport, mode: UiMode = "advanced") {
  const uiMode = createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: mode }) });
  const api = createBotsApi(async (request) =>
    request.path === "/projects" ? { status: 200, body: { items: [project], nextCursor: null } } : transport(request),
  );
  const inbox = createInbox(
    api,
    () => true,
    () => {},
  );
  const mounted = mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <UiModeProvider controller={uiMode}>
        <BotsContext value={bots}>
          <InboxContext value={inbox}>
            <RoutinesPage />
          </InboxContext>
        </BotsContext>
      </UiModeProvider>
    </I18nProvider>
  ));
  return { ...mounted, uiMode };
}

export function mountProposal(proposal: RoutineProposal, transport: Transport) {
  const routines = createBotsApi(transport).routines;
  if (!routines) throw Error("routines");
  return mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <BotsContext value={bots}>
        <RoutineProposalCard proposal={proposal} api={routines} offline={false} />
      </BotsContext>
    </I18nProvider>
  ));
}

export function mountEditor(onSave: (draft: RoutineDraft) => void, initial?: RoutineDraft) {
  return mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <RoutineEditor initial={initial} busy={false} onSave={onSave} onCancel={() => {}} />
    </I18nProvider>
  ));
}
