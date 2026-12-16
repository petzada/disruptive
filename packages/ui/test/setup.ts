/**
 * Harness for Solid components under `bun test`.
 *
 * - registers happy-dom as the global DOM;
 * - compiles `.tsx` with Solid's own compiler (`@solidjs/compiler`) instead of Bun's React-style JSX;
 * - points `solid-js` and `@solidjs/web` at their browser builds. Bun resolves them with the
 *   `node` condition, which is Solid's server build (no reactivity, no DOM). A runtime plugin
 *   can't redirect bare specifiers, and other test files may already have the server build
 *   cached, so the plugin rewrites the import specifiers of the modules it loads (our `.tsx`,
 *   Kobalte, its primitives and Solid's own browser files) to the absolute browser paths.
 *
 * The `.tsx` of `packages/ui` and of `apps/web` (its presentational components) are compiled, and
 * the i18n context gets the browser build too.
 * The plugin only affects modules loaded after it is registered: tests call `setupDom()` and
 * then load components with `await import()`.
 */
import { dirname, isAbsolute, join, resolve } from "node:path";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";

let ready = false;

const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(solid-js|@solidjs\/web|@disruptive\/i18n)\2/g;
const RELATIVE_TS = /(["'])(\.\/[^"']+\.ts)\1/g;
/** Query that gives browser-only modules a second instance isolated from Bun's server-build cache. */
const DOM_QUERY = "?dom";
const WEB_REACTIVE =
  /[\\/]apps[\\/]web[\\/]src[\\/](lib[\\/](ade[\\/]context|prefs[\\/](context|uiMode)|updater[\\/]index|onboarding[\\/]store|projects[\\/](actions|store)|bots[\\/](store|roster|index|conversation|approvals|projects|decisions|board|search)|thread[\\/]pending)|settings[\\/][^\\/]+|shell[\\/]palette[\\/][^\\/]+)\.ts(\?dom)?$/;

function rewrite(code: string, targets: Record<string, string>): string {
  return code.replace(SPECIFIER, (match, lead: string, quote: string, name: string) => {
    const target = targets[name];
    return target === undefined ? match : `${lead}${quote}${target.replaceAll("\\", "/")}${quote}`;
  });
}

/**
 * Network globals that stay Bun's own. `bun test` runs every file in one process, so a server test that
 * runs after a DOM test would otherwise get happy-dom's `Response` (and `Bun.serve` rejects it).
 */
const NATIVE_GLOBALS = [
  "fetch",
  "Request",
  "Response",
  "Headers",
  "FormData",
  "Blob",
  "File",
  "URL",
  "URLSearchParams",
  "WebSocket",
  "AbortController",
  "AbortSignal",
  "ReadableStream",
  "WritableStream",
  "TransformStream",
  "TextEncoder",
  "TextDecoder",
] as const;

export function setupDom(): void {
  if (ready) return;
  ready = true;
  const g = globalThis as Record<string, unknown>;
  const natives = NATIVE_GLOBALS.map((name) => [name, g[name]] as const);
  GlobalRegistrator.register({ url: "http://localhost/" });
  for (const [name, value] of natives) g[name] = value;

  const solidDir = dirname(Bun.resolveSync("solid-js/package.json", import.meta.dir));
  const webDir = dirname(Bun.resolveSync("@solidjs/web/package.json", import.meta.dir));
  const targets: Record<string, string> = {
    "solid-js": join(solidDir, "dist", "solid.js"),
    "@solidjs/web": join(webDir, "dist", "web.js"),
    // Another test file may have loaded `@disruptive/i18n` before this ran (e.g. through a lib that
    // detects the locale), caching its context on Solid's server build. Compiled components get
    // their own instance of the package, keyed by a query, so the cache never leaks into them.
    "@disruptive/i18n": join(import.meta.dir, "..", "..", "i18n", "src", "index.ts") + DOM_QUERY,
  };

  plugin({
    name: "solid-test",
    setup(build) {
      build.onLoad({ filter: /[\\/](packages[\\/]ui|apps[\\/]web)[\\/].*\.tsx$/ }, async (args) => {
        const { transform } = await import("@solidjs/compiler");
        const source = await Bun.file(args.path).text();
        const result = transform(source, { filename: args.path, generate: "dom" });
        return { contents: rewrite(result.code, targets), loader: "ts" };
      });
      // The i18n context (`I18nProvider`, `useI18n`) is plain `.ts`: without the browser build, a
      // provider around a component breaks Kobalte's portals (dialogs, menus) under it.
      build.onLoad({ filter: /[\\/]packages[\\/]i18n[\\/]src[\\/]context\.ts$/ }, async (args) => ({
        contents: rewrite(await Bun.file(args.path).text(), targets),
        loader: "ts",
      }));
      // A non-DOM test can cache a reactive module on Solid's server build before setupDom()
      // (e.g. thread/store imports projects/store). Use one browser instance per module, shared
      // by fixtures and components, just like the i18n context.
      build.onResolve({ filter: /\.ts$/ }, ({ path, importer }) => {
        if (!importer || (!path.startsWith(".") && !isAbsolute(path))) return;
        const resolved = resolve(dirname(importer), path);
        if (WEB_REACTIVE.test(resolved)) return { path: resolved + DOM_QUERY };
      });
      build.onLoad({ filter: WEB_REACTIVE }, async ({ path }) => ({
        contents: rewrite(await Bun.file(path.replace(/\?dom$/, "")).text(), targets),
        loader: "ts",
      }));
      build.onLoad({ filter: /[\\/]packages[\\/]i18n[\\/]src[\\/][^\\/]+\.ts\?dom$/ }, async (args) => {
        const source = await Bun.file(args.path.slice(0, -DOM_QUERY.length)).text();
        const local = source.replace(
          RELATIVE_TS,
          (_match, quote: string, path: string) => `${quote}${path}${DOM_QUERY}${quote}`,
        );
        return { contents: rewrite(local, targets), loader: "ts" };
      });
      build.onLoad(
        {
          filter:
            /[\\/]node_modules[\\/].*(@kobalte|@solid-primitives|@solidjs[\\/]web[\\/]dist[\\/]web|solid-js[\\/]dist[\\/]solid).*\.js$/,
        },
        async (args) => ({ contents: rewrite(await Bun.file(args.path).text(), targets), loader: "js" }),
      );
    },
  });
}
