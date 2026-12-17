import { createRouter, hashHistory } from "@solidjs/router";
import type { JSX } from "@solidjs/web";

import { BoardPage } from "./bots/BoardPage.tsx";
import { BotDmPage, DesktopDecisionsPage, EditBotPage, NewBotPage } from "./bots/BotPages.tsx";
import { ConnectorsPage } from "./bots/connectors/ConnectorsPage.tsx";
import { ProjectPage } from "./bots/ProjectPage.tsx";
import { RoutinesPage } from "./bots/RoutinesPage.tsx";
import { SkillsPage } from "./bots/skills/SkillsPage.tsx";
import { ToolsHubPage } from "./bots/ToolsHubPage.tsx";
import { WhatsAppPage } from "./bots/whatsapp/WhatsAppPage.tsx";
import { OnboardingRoot } from "./onboarding/OnboardingRoot.tsx";
import { SettingsPage } from "./settings/SettingsPage.tsx";
import { Home } from "./shell/Home.tsx";
import { Shell } from "./shell/Shell.tsx";
import { NewThreadPage, ThreadPage } from "./shell/ThreadPages.tsx";

/**
 * Routes of the shell. Hash history: the desktop build is served from Tauri's custom protocol,
 * where only `index.html` exists, so the path lives after the `#`. The dev gallery
 * (`#/dev/gallery`) is mounted before the router, only in dev (see `main.tsx`).
 */
export const Router = createRouter({
  routes: [
    { path: "/", component: Home },
    { path: "/settings/:section?", component: SettingsPage },
    // The first run (1.8.1) goes over the shell body; the center under it is the empty Home.
    { path: "/welcome/:step?", component: Home },
    { path: "/new/:projectId?", component: NewThreadPage },
    { path: "/thread/:threadId", component: ThreadPage },
    { path: "/tools", component: ToolsHubPage },
    { path: "/routines", component: RoutinesPage },
    { path: "/skills", component: SkillsPage },
    { path: "/connectors", component: ConnectorsPage },
    { path: "/whatsapp", component: WhatsAppPage },
    { path: "/decisions", component: DesktopDecisionsPage },
    // The M2 route of the screen still opens it.
    { path: "/approvals", component: DesktopDecisionsPage },
    { path: "/board", component: BoardPage },
    { path: "/bot-projects/:projectId/board", component: BoardPage },
    { path: "/bot-projects/:projectId/connectors", component: ConnectorsPage },
    { path: "/bot-projects/:projectId", component: ProjectPage },
    { path: "/bots/new", component: NewBotPage },
    { path: "/bots/:botId/edit", component: EditBotPage },
    { path: "/bots/:botId", component: BotDmPage },
    { path: "*", component: Home },
  ],
  history: hashHistory(),
});

export function App(): JSX.Element {
  return (
    <Router>
      {(route) => (
        <OnboardingRoot>
          <Shell>{route.children}</Shell>
        </OnboardingRoot>
      )}
    </Router>
  );
}
