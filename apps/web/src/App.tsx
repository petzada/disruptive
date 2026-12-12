import { createRouter, hashHistory } from "@solidjs/router";
import type { JSX } from "@solidjs/web";

import { SettingsPage } from "./settings/SettingsPage.tsx";
import { Home } from "./shell/Home.tsx";
import { Shell } from "./shell/Shell.tsx";

/**
 * Routes of the shell. Hash history: the desktop build is served from Tauri's custom protocol,
 * where only `index.html` exists, so the path lives after the `#`. The dev gallery
 * (`#/dev/gallery`) is mounted before the router, only in dev (see `main.tsx`).
 */
export const Router = createRouter({
  routes: [
    { path: "/", component: Home },
    { path: "/settings", component: SettingsPage },
    { path: "*", component: Home },
  ],
  history: hashHistory(),
});

export function App(): JSX.Element {
  return <Router>{(route) => <Shell>{route.children}</Shell>}</Router>;
}
