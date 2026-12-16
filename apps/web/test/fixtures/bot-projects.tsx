import type { BotProject } from "@disruptive/contracts";
import type { BotsApiRequest, BotsApiResponse } from "@disruptive/desktop";
import { createI18n, I18nProvider } from "@disruptive/i18n";
import { createSignal } from "solid-js";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { DmPage } from "../../src/bots/Conversation.tsx";
import { ProjectNavigate, ProjectScreen } from "../../src/bots/ProjectPage.tsx";
import { createBotsApi } from "../../src/lib/bots/api.ts";
import { createInbox, InboxContext } from "../../src/lib/bots/conversation.ts";
import {
  type BotProjectsController,
  BotProjectsProvider,
  createBotProjectsController,
  projectApi,
} from "../../src/lib/bots/projects.ts";
import { BotRosterProvider, createBotRosterController } from "../../src/lib/bots/roster.ts";
import type { Vault } from "../../src/lib/bots/vault.ts";
import { memoryStore } from "../../src/lib/prefs/storage.ts";
import { createUiMode, UI_MODE_STORAGE_KEY, type UiMode, UiModeProvider } from "../../src/lib/prefs/uiMode.ts";
import { BotsSection, type BotsSectionProps } from "../../src/shell/sidebar/BotsSection.tsx";
import { BOT_DEPLOY, BOT_TESS } from "./bots-form.tsx";

export const ALPHA = "a1a1a1a1-0000-4000-8000-000000000001";
export const ZETA = "a1a1a1a1-0000-4000-8000-000000000002";
export const PERSONAL = "a1a1a1a1-0000-4000-8000-000000000003";
export const OLD = "a1a1a1a1-0000-4000-8000-000000000004";

export function botProject(id: string, name: string, botIds: string[], extra: Partial<BotProject> = {}): BotProject {
  return {
    id,
    name,
    description: "",
    context: "",
    personal: false,
    botIds,
    repos: [],
    updatedAt: "2026-12-15T10:00:00.000Z",
    ...extra,
  };
}

/** Server order on purpose scrambled: the sidebar must still put Pessoal last. */
export const PROJECTS: BotProject[] = [
  botProject(PERSONAL, "Pessoal", [BOT_DEPLOY.id], { personal: true }),
  botProject(ZETA, "Zeta", [BOT_TESS.id]),
  botProject(OLD, "Antigo", [BOT_TESS.id, BOT_DEPLOY.id], { archivedAt: "2026-12-01T10:00:00.000Z" }),
  botProject(ALPHA, "Alpha", [BOT_TESS.id]),
];

export function mountGroupedSection(props: Omit<BotsSectionProps, "roster" | "projects"> = {}, locale = "pt-BR") {
  const roster = createBotRosterController({ api: undefined, initialItems: [BOT_TESS, BOT_DEPLOY] });
  const projects = createBotProjectsController({ api: undefined, initialItems: PROJECTS });
  return mount(() => (
    <I18nProvider i18n={createI18n({ locale: locale as "pt-BR" | "en" })}>
      <BotsSection roster={roster} projects={projects} {...props} />
    </I18nProvider>
  ));
}

type Transport = (request: BotsApiRequest) => Promise<BotsApiResponse>;

/** A server that keeps one DM per (bot, project), like `conversation (workspace_id, bot_id, project_id)`. */
export function dmServer() {
  const calls: BotsApiRequest[] = [];
  const conversation = (projectId: string) => `c0c0c0c0-0000-4000-8000-${projectId.slice(-12)}`;
  const transport: Transport = async (request) => {
    calls.push(request);
    const path = request.path;
    if (path.endsWith("/dm")) {
      const projectId = (request.body as { projectId?: string }).projectId ?? PERSONAL;
      return { status: 200, body: { conversationId: conversation(projectId), projectId } };
    }
    if (path.endsWith("/suggestions") || path.startsWith("/routine-proposals"))
      return { status: 200, body: { items: [], nextCursor: null } };
    if (path.includes("/messages")) {
      const id = path.split("/")[2] ?? "";
      const project = [ALPHA, ZETA, PERSONAL].find((p) => conversation(p) === id) ?? "?";
      return {
        status: 200,
        body: {
          items: [
            {
              id: `m-${project}`,
              conversationId: id,
              role: "owner",
              text: `histórico de ${project}`,
              createdAt: "2026-12-15T10:00:00.000Z",
            },
          ],
          nextCursor: null,
        },
      };
    }
    return { status: 404, body: null };
  };
  return { calls, transport, conversation };
}

export function mountProjectDm(transport: Transport, initial: string) {
  const api = createBotsApi(transport);
  const inbox = createInbox(
    api,
    () => true,
    () => {},
  );
  const [project, setProject] = createSignal(initial);
  const view = mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <InboxContext value={inbox}>
        <DmPage bot={BOT_TESS} projectId={project()} />
      </InboxContext>
    </I18nProvider>
  ));
  return { ...view, setProject };
}

export function projectsController(transport: Transport): BotProjectsController {
  const call = async <T,>(request: BotsApiRequest, decode: (raw: unknown) => T) =>
    decode((await transport(request)).body);
  let n = 0;
  return createBotProjectsController({
    api: projectApi(call, () => `1c7a2d2f-7d3c-4e2b-8b8f-${String(++n).padStart(12, "0")}`),
  });
}

export function withProjects(controller: BotProjectsController, children: () => unknown) {
  const roster = createBotRosterController({
    api: undefined,
    initialItems: [BOT_TESS, BOT_DEPLOY],
    initialConnection: "connected",
  });
  return (
    <BotRosterProvider controller={roster}>
      <BotProjectsProvider controller={controller}>{children() as never}</BotProjectsProvider>
    </BotRosterProvider>
  );
}

export function mountProjectPage(
  id: string,
  controller: BotProjectsController,
  vault?: Pick<Vault, "list">,
  locale: "pt-BR" | "en" = "pt-BR",
  mode: UiMode = "advanced",
) {
  const visited: string[] = [];
  const inbox = { vault } as unknown as ReturnType<typeof createInbox>;
  const uiMode = createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: mode }) });
  const view = mount(() => (
    <I18nProvider i18n={createI18n({ locale })}>
      <UiModeProvider controller={uiMode}>
        <InboxContext value={vault === undefined ? null : inbox}>
          <ProjectNavigate value={(path) => visited.push(path)}>
            {withProjects(controller, () => (
              <ProjectScreen id={id} />
            ))}
          </ProjectNavigate>
        </InboxContext>
      </UiModeProvider>
    </I18nProvider>
  ));
  return { ...view, visited, uiMode };
}
