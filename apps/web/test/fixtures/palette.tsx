import type { AdeSearchHit, BotSearchHit } from "@disruptive/contracts";
import { createI18n, I18nProvider, type Locale } from "@disruptive/i18n";
import { createSignal } from "solid-js";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import type { PaletteEnv } from "../../src/shell/palette/actions.ts";
import { CommandPalette, usePaletteShortcut } from "../../src/shell/palette/CommandPalette.tsx";
import type {
  AdeSearchRequest,
  GlobalSearchSources,
  VpsLink,
  VpsSearchRequest,
} from "../../src/shell/palette/useGlobalSearch.ts";

export const ADE_PROJECT = "p-loja";
export const BOT_ID = "11111111-1111-4111-8111-111111111111";
export const VPS_PROJECT = "22222222-2222-4222-8222-222222222222";

/** Uma resposta que o teste solta quando quiser. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export interface PaletteServer {
  readonly adeCalls: AdeSearchRequest[];
  readonly vpsCalls: VpsSearchRequest[];
  /** Responde a ADE. Padrão: nada. */
  ade: (request: AdeSearchRequest) => Promise<readonly AdeSearchHit[]>;
  /** Responde a VPS. Padrão: nada. */
  vps: (request: VpsSearchRequest) => Promise<readonly BotSearchHit[]>;
  link: VpsLink;
}

export function paletteServer(): PaletteServer {
  // The link is reactive in the app (bots store): a signal here too.
  const [link, setLink] = createSignal<VpsLink>("online");
  return {
    adeCalls: [],
    vpsCalls: [],
    ade: async () => [],
    vps: async () => [],
    get link() {
      return link();
    },
    set link(value: VpsLink) {
      setLink(value);
    },
  };
}

export function mountPalette(
  options: {
    readonly server?: PaletteServer;
    readonly env?: Partial<PaletteEnv>;
    readonly locale?: Locale;
    readonly debounceMs?: number;
    readonly withVps?: boolean;
  } = {},
) {
  const server = options.server ?? paletteServer();
  const visited: string[] = [];
  let dark = false;
  let advanced = false;
  const env: PaletteEnv = {
    navigate: (path) => visited.push(path),
    openFile: (projectId, path) => visited.push(`file:${projectId}:${path}`),
    toggleTheme: () => {
      dark = !dark;
      visited.push(dark ? "theme:dark" : "theme:light");
    },
    isDark: () => dark,
    toggleUiMode: () => {
      advanced = !advanced;
      visited.push(advanced ? "uiMode:advanced" : "uiMode:simple");
    },
    isAdvanced: () => advanced,
    activeProject: () => ({ id: ADE_PROJECT, name: "loja-checkout" }),
    bots: () => [{ id: BOT_ID, name: "Tess · QA" }],
    recentThreads: () => [{ id: "t-recent", title: "Corrigir imposto no checkout", projectName: "loja-checkout" }],
    ...options.env,
  };
  const sources: GlobalSearchSources = {
    ade: (request) => {
      server.adeCalls.push(request);
      return server.ade(request);
    },
    vps:
      options.withVps === false
        ? undefined
        : (request) => {
            server.vpsCalls.push(request);
            return server.vps(request);
          },
    vpsLink: () => server.link,
    activeProjectId: () => ADE_PROJECT,
    debounceMs: options.debounceMs ?? 0,
  };
  function Harness() {
    const [open, setOpen] = createSignal(false);
    usePaletteShortcut(() => setOpen(true));
    return (
      <>
        <button type="button" id="before">
          Antes
        </button>
        <CommandPalette open={open()} onClose={() => setOpen(false)} env={env} sources={sources} />
      </>
    );
  }
  const view = mount(() => (
    <I18nProvider i18n={createI18n({ locale: options.locale ?? "pt-BR" })}>
      <Harness />
    </I18nProvider>
  ));
  return { ...view, server, visited };
}
