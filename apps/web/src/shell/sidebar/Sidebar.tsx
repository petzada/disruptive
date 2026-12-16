/**
 * Sidebar of screen 01 (spec m1/01 §Sidebar): "Nova thread" (`Ctrl+N`), "Buscar" (`Ctrl+K`, only
 * threads and projects in M1), the project sections and Ajustes at the bottom.
 */
import type { Project } from "@disruptive/contracts";
import { type TranslationKey, useI18n } from "@disruptive/i18n";
import { Button, Dialog, Icon, IconButton, Kbd, Menu, MenuContent, MenuItem, MenuTrigger } from "@disruptive/ui";
import { useLocation, useNavigate } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { IssuePicker } from "../../issues/IssuePicker.tsx";
import { newThreadPath } from "../../issues/route.ts";
import { useAde } from "../../lib/ade/context.ts";
import { useDecisions } from "../../lib/bots/decisions.ts";
import { usePrefs } from "../../lib/prefs/context.ts";
import { useProjectActions } from "../../lib/projects/actions.ts";
import { addProjectApi } from "../../lib/projects/add.ts";
import { hasNativeFolderPicker, pickFolder } from "../../lib/projects/native.ts";
import {
  normalizeQuery,
  runningCount,
  searchProjects,
  threadsView,
  VISIBLE_THREADS,
} from "../../lib/projects/state.ts";
import { useProjects } from "../../lib/projects/store.ts";
import { useAdePending } from "../../lib/thread/pending.ts";
import { SetupStrip } from "../../onboarding/SetupStrip.tsx";
import { settingsPath } from "../../settings/sections.ts";
import { PANEL_IDS } from "../TitleBar.tsx";
import { AddProjectDialogs, AddProjectNotice, createAddProject, DropOverlay } from "./add/AddProjectDialogs.tsx";
import { BotsSection, botIdFromPath, botProjectDmPath, botProjectIdFromPath } from "./BotsSection.tsx";
import { type ProjectNode, ProjectTree } from "./ProjectTree.tsx";

const PROJECTS_TITLE_ID = "sidebar-projects-title";

/** `/thread/<id>` → the id. */
export function threadIdFromPath(pathname: string): string | undefined {
  const match = /^\/thread\/([^/]+)/.exec(pathname);
  return match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);
}

const isShortcut = (event: KeyboardEvent, key: string) =>
  (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === key;

export function Sidebar(): JSX.Element {
  const i18n = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const prefs = usePrefs();
  const projects = useProjects();
  const actions = useProjectActions();
  const decisions = useDecisions();
  const adePending = useAdePending();
  // Decisões: VPS items plus the local ADE requests (spec M3-07).
  const pendingDecisions = () => (decisions?.pendingCount() ?? 0) + (adePending?.pendingCount() ?? 0);
  const onDecisions = () => location.pathname === "/decisions" || location.pathname === "/approvals";
  const onBoard = () => location.pathname === "/board" || /^\/bot-projects\/[^/]+\/board$/.test(location.pathname);
  const dmProjectId = () => {
    const value = new URLSearchParams(location.search).get("project");
    return value === null || value === "" ? undefined : value;
  };

  const [query, setQuery] = createSignal<string | undefined>(undefined);
  const [activeProjectId, setActiveProjectId] = createSignal<string | undefined>(undefined);
  const [removing, setRemoving] = createSignal<Project | undefined>(undefined);
  const [removeBusy, setRemoveBusy] = createSignal(false);
  let searchInput: HTMLInputElement | undefined;
  let searchButton: HTMLButtonElement | undefined;
  let tree: HTMLElement | undefined;

  const selectedThreadId = createMemo(() => threadIdFromPath(location.pathname));
  const searching = createMemo(() => normalizeQuery(query() ?? "") !== "");

  const nodes = createMemo((): ProjectNode[] => {
    const ordered = projects.ordered();
    if (searching()) {
      return searchProjects(ordered, projects.state.threads, query() ?? "").map((result) => {
        const all = projects.threadsOf(result.project.id);
        return {
          project: result.project,
          threads: result.threads,
          hidden: 0,
          showingAll: false,
          running: runningCount(all),
          expanded: true,
          hasThreads: all.length > 0,
        };
      });
    }
    return ordered.map((project) => {
      const all = projects.threadsOf(project.id);
      const showAll = projects.showsAll(project.id);
      const view = threadsView(all, showAll);
      return {
        project,
        threads: view.visible,
        hidden: view.hidden,
        showingAll: showAll && all.length > VISIBLE_THREADS,
        running: runningCount(all),
        expanded: !project.collapsed,
        hasThreads: all.length > 0,
      };
    });
  });

  /** The project of `Ctrl+N`: the open thread's, else the last one focused in the tree, else the first. */
  const activeProject = createMemo((): Project | undefined => {
    const threadId = selectedThreadId();
    if (threadId !== undefined) {
      for (const [projectId, threads] of Object.entries(projects.state.threads)) {
        if (threads.some((thread) => thread.id === threadId)) return projects.state.projects[projectId];
      }
    }
    const focused = activeProjectId();
    const fromFocus = focused === undefined ? undefined : projects.state.projects[focused];
    return fromFocus ?? projects.ordered()[0];
  });

  const newThread = () => {
    const project = activeProject();
    navigate(project === undefined ? "/new" : newThreadPath(project.id));
  };

  // "A partir de uma issue" (spec m1/07): from the project menu or "Nova thread ▾".
  const ade = useAde();

  // "+ Projeto" (spec m1/01): Abrir pasta, Clonar do GitHub, Detectar, and folders dropped on the window.
  const native = hasNativeFolderPicker();
  const addApi = createMemo(() => {
    const client = ade.client;
    return client === undefined ? undefined : addProjectApi(client, projects.onCloneProgress);
  });
  const add = createAddProject({
    api: addApi,
    onAdded: projects.added,
    native,
    pickFolder,
    pickerTitle: () => i18n.t("addProject.openFolder.pickerTitle"),
  });
  const [issuesFor, setIssuesFor] = createSignal<Project | undefined>(undefined);
  /** After the menu that asked for it has closed (and given focus back), so the dialog keeps the focus. */
  const openIssues = (project: Project | undefined) => {
    if (project !== undefined) setTimeout(() => setIssuesFor(project), 0);
  };
  const loadIssues = (query: string, page: number) => {
    const project = issuesFor();
    const client = ade.client;
    if (project === undefined || client === undefined) return Promise.resolve({ issues: [] });
    return client.run((rpc) =>
      rpc["github.listIssues"]({ projectId: project.id, page, ...(query === "" ? {} : { query }) }),
    );
  };

  const openSearch = () => {
    prefs.setPanel("sidebar", true);
    if (query() === undefined) setQuery("");
    queueMicrotask(() => {
      searchInput?.focus();
      searchInput?.select();
    });
  };

  const closeSearch = () => {
    setQuery(undefined);
    queueMicrotask(() => searchButton?.focus());
  };

  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (isShortcut(event, "n")) {
      event.preventDefault();
      newThread();
    } else if (isShortcut(event, "k")) {
      event.preventDefault();
      openSearch();
    }
  };
  window.addEventListener("keydown", onWindowKeyDown);
  onCleanup(() => window.removeEventListener("keydown", onWindowKeyDown));

  const removingRunning = createMemo(() => {
    const project = removing();
    return project === undefined ? 0 : runningCount(projects.threadsOf(project.id));
  });

  const confirmRemove = async () => {
    const project = removing();
    if (project === undefined) return;
    const openThread = selectedThreadId();
    const ownsOpenThread = projects.threadsOf(project.id).some((thread) => thread.id === openThread);
    setRemoveBusy(true);
    await projects.remove(project.id);
    setRemoveBusy(false);
    setRemoving(undefined);
    if (ownsOpenThread) navigate("/");
  };

  const addItem = (props: {
    icon: "folder-open" | "git-branch" | "search";
    label: string;
    run?: (() => void) | undefined;
  }) => (
    <MenuItem
      icon={props.icon}
      disabled={props.run === undefined}
      detail={props.run === undefined ? i18n.t("sidebar.soon") : undefined}
      onSelect={() => props.run?.()}
    >
      {props.label}
    </MenuItem>
  );

  return (
    <nav id={PANEL_IDS.sidebar} class="sidebar" aria-label={i18n.t("shell.navigation")}>
      <div class="sb-scroll">
        <div class="nav">
          <div class="nav-split">
            <button type="button" class="nav-item" onClick={newThread}>
              <Icon name="square-rounded-plus" />
              {i18n.t("sidebar.newThread")}
              <span class="count">
                <Kbd>Ctrl N</Kbd>
              </span>
            </button>
            <Menu placement="bottom-end">
              <MenuTrigger
                variant="ghost"
                size="sm"
                icon="chevron-down"
                class="btn-icon"
                aria-label={i18n.t("sidebar.newThreadMenu")}
                title={i18n.t("sidebar.newThreadMenu")}
              />
              <MenuContent>
                <MenuItem icon="square-rounded-plus" shortcut="Ctrl N" onSelect={newThread}>
                  {i18n.t("sidebar.blankThread")}
                </MenuItem>
                <MenuItem
                  icon="circle-dot"
                  disabled={activeProject() === undefined}
                  onSelect={() => openIssues(activeProject())}
                >
                  {i18n.t("sidebar.fromIssue")}
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
          <button
            type="button"
            class={["nav-item", { selected: onDecisions() }]}
            aria-current={onDecisions() ? "page" : undefined}
            onClick={() => navigate("/decisions")}
          >
            <Icon name="hand-stop" />
            {i18n.t("decisions.nav")}
            <Show when={pendingDecisions() > 0}>
              <span class="count ap-count-warn">{pendingDecisions()}</span>
            </Show>
          </button>
          <button
            type="button"
            class={["nav-item", { selected: location.pathname === "/routines" }]}
            aria-current={location.pathname === "/routines" ? "page" : undefined}
            onClick={() => navigate("/routines")}
          >
            <Icon name="clock-hour-4" />
            {i18n.t("routines.title")}
          </button>
          <button
            type="button"
            class={["nav-item", { selected: onBoard() }]}
            aria-current={onBoard() ? "page" : undefined}
            onClick={() => navigate("/board")}
          >
            <Icon name="list-check" />
            {i18n.t("board.nav")}
          </button>
          <Show
            when={query() !== undefined}
            fallback={
              <button type="button" class="nav-item" ref={(element) => (searchButton = element)} onClick={openSearch}>
                <Icon name="search" />
                {i18n.t("sidebar.search")}
                <span class="count">
                  <Kbd>Ctrl K</Kbd>
                </span>
              </button>
            }
          >
            <div class="sb-search">
              <Icon name="search" />
              <input
                ref={(element) => (searchInput = element)}
                type="search"
                class="sb-search-input"
                value={query() ?? ""}
                placeholder={i18n.t("sidebar.searchLabel")}
                aria-label={i18n.t("sidebar.searchLabel")}
                aria-controls={PROJECTS_TITLE_ID}
                onInput={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    closeSearch();
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    tree?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
                  }
                }}
              />
              <IconButton size="sm" icon="x" label={i18n.t("sidebar.clearSearch")} onClick={closeSearch} />
            </div>
          </Show>
        </div>

        <section class="sb-section" aria-labelledby={PROJECTS_TITLE_ID}>
          <div class="sb-head">
            <h2 id={PROJECTS_TITLE_ID} class="sb-title">
              {i18n.t("sidebar.projects")}
            </h2>
            <Menu placement="bottom-end">
              <MenuTrigger
                variant="ghost"
                size="sm"
                icon="plus"
                class="btn-icon"
                aria-label={i18n.t("sidebar.addProject")}
                title={i18n.t("sidebar.addProject")}
              />
              <MenuContent>
                {addItem({
                  icon: "folder-open",
                  label: i18n.t("sidebar.add.openFolder"),
                  run: actions.openFolder ?? add.openFolder,
                })}
                {addItem({
                  icon: "git-branch",
                  label: i18n.t("sidebar.add.clone"),
                  run: actions.cloneFromGitHub ?? (addApi() === undefined ? undefined : add.cloneFromGitHub),
                })}
                {addItem({
                  icon: "search",
                  label: i18n.t("sidebar.add.detect"),
                  run: actions.detectRepositories ?? (addApi() === undefined ? undefined : add.detectRepositories),
                })}
              </MenuContent>
            </Menu>
          </div>

          <AddProjectNotice add={add} />

          <Show when={projects.failure()}>
            {(failure) => (
              <div class="sb-alert" role="alert">
                <Icon name="alert-circle" />
                <span class="sb-alert-text">{i18n.t(failure().key as TranslationKey, failure().vars)}</span>
                <IconButton size="sm" icon="x" label={i18n.t("sidebar.dismiss")} onClick={projects.dismissFailure} />
              </div>
            )}
          </Show>

          <Switch>
            <Match when={projects.state.status === "idle" || projects.state.status === "loading"}>
              <div class="sb-skeleton" role="status" aria-label={i18n.t("sidebar.loading")}>
                <For each={[0, 1, 2]}>
                  {() => (
                    <div class="sb-skel-group">
                      <span class="sb-skel sb-skel-head" />
                      <span class="sb-skel" />
                      <span class="sb-skel sb-skel-short" />
                    </div>
                  )}
                </For>
              </div>
            </Match>
            <Match when={projects.state.status === "error"}>
              <div class="sb-empty">
                <p>{i18n.t("sidebar.loadFailed")}</p>
                <Button size="sm" onClick={() => void projects.reload()}>
                  {i18n.t("sidebar.retry")}
                </Button>
              </div>
            </Match>
            <Match when={projects.ordered().length === 0}>
              <p class="sb-empty">{i18n.t("shell.noProjects")}</p>
            </Match>
            <Match when={searching() && nodes().length === 0}>
              <div class="sb-empty" role="status">
                <p>{i18n.t("sidebar.noResults", { query: (query() ?? "").trim() })}</p>
                <Button size="sm" variant="ghost" onClick={closeSearch}>
                  {i18n.t("sidebar.clearSearch")}
                </Button>
              </div>
            </Match>
            <Match when={true}>
              <ProjectTree
                nodes={nodes()}
                selectedThreadId={selectedThreadId()}
                labelledBy={PROJECTS_TITLE_ID}
                t={i18n.t}
                ref={(element) => (tree = element)}
                handlers={{
                  openThread: (threadId) => navigate(`/thread/${encodeURIComponent(threadId)}`),
                  setCollapsed: (projectId, collapsed) => void projects.update(projectId, { collapsed }),
                  setShowAll: (projectId, showAll) => projects.setShowsAll(projectId, showAll),
                  renameProject: (projectId, name) => void projects.update(projectId, { name }),
                  renameThread: (threadId, title) => void projects.renameThread(threadId, title),
                  setPinned: (projectId, pinned) => void projects.update(projectId, { pinned }),
                  setPermissionDefault: (projectId, mode) =>
                    void projects.update(projectId, { permissionModeDefault: mode }),
                  revealFolder:
                    actions.revealFolder === undefined ? undefined : (project) => actions.revealFolder?.(project.path),
                  remove: (project) => setRemoving(project),
                  newFromIssue: (project) => openIssues(project),
                  focusProject: (projectId) => setActiveProjectId(projectId),
                }}
              />
            </Match>
          </Switch>
        </section>

        <BotsSection
          selectedBotId={botIdFromPath(location.pathname)}
          selectedProjectId={dmProjectId()}
          openProjectId={botProjectIdFromPath(location.pathname)}
          creating={location.pathname === "/bots/new"}
          onCreate={() => navigate("/bots/new")}
          onOpenBot={(botId, projectId) => navigate(botProjectDmPath(botId, projectId))}
          onOpenProject={(projectId) => navigate(`/bot-projects/${encodeURIComponent(projectId)}`)}
          onCreateProject={() => navigate("/bot-projects/new")}
          onEditBot={(botId) => navigate(`/bots/${encodeURIComponent(botId)}/edit`)}
          onConnectVps={() => navigate(settingsPath("devices"))}
        />
      </div>
      <SetupStrip />
      <div class="sb-foot">
        <span class="sb-foot-spacer" />
        <IconButton
          size="sm"
          icon="settings"
          label={i18n.t("shell.shortcut", { action: i18n.t("shell.settings"), keys: "Ctrl+," })}
          onClick={() => navigate("/settings")}
        />
      </div>

      <AddProjectDialogs
        add={add}
        api={addApi()}
        onAdded={projects.added}
        onConnectGitHub={() => navigate("/settings")}
        pickFolder={native ? pickFolder : undefined}
      />
      <DropOverlay add={add} />

      <IssuePicker
        open={issuesFor() !== undefined}
        onOpenChange={(open) => {
          if (!open) setIssuesFor(undefined);
        }}
        projectName={issuesFor()?.name ?? ""}
        load={loadIssues}
        onPick={(issue) => {
          const project = issuesFor();
          if (project !== undefined) navigate(newThreadPath(project.id, issue.number));
        }}
        onConnect={() => navigate(settingsPath("github"))}
      />

      <Dialog
        open={removing() !== undefined}
        onOpenChange={(open) => {
          if (!open) setRemoving(undefined);
        }}
        dismissible={!removeBusy()}
        title={i18n.t("sidebar.removeDialog.title", { name: removing()?.name ?? "" })}
        description={i18n.t("sidebar.removeDialog.description")}
        actions={
          <>
            <Button disabled={removeBusy()} onClick={() => setRemoving(undefined)}>
              {i18n.t("sidebar.removeDialog.cancel")}
            </Button>
            <Button variant="danger" loading={removeBusy()} onClick={() => void confirmRemove()}>
              {i18n.t("sidebar.removeDialog.confirm")}
            </Button>
          </>
        }
      >
        <Show when={removingRunning() > 0}>
          <p class="sb-dialog-warn">
            <Icon name="alert-triangle" />
            {i18n.t("sidebar.removeDialog.running", { count: removingRunning() })}
          </p>
        </Show>
      </Dialog>
    </nav>
  );
}
