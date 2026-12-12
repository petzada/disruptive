/**
 * "Entrar" of the step Ferramentas (spec m1/08): a terminal inside the card, in the user folder,
 * with the sign-in command already typed and run (`claude auth login`, `gh auth login`). The user
 * finishes in the terminal (or the browser it opens); meanwhile the tool is checked every few
 * seconds and, once it is signed in, the card says so by itself. Closing the card kills the shell.
 *
 * It has its own terminal store, so its surface never fights the bottom panel's for the output.
 */
import { useI18n } from "@disruptive/i18n";
import { IconButton } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, onSettled, Show } from "solid-js";

import { useAde } from "../lib/ade/context.ts";
import { LOGIN_POLL_MS, type LoginTool, loginCommand } from "../lib/onboarding/state.ts";
import { useOnboarding } from "../lib/onboarding/store.ts";
import { createTerminals, TerminalsProvider } from "../lib/terminal/store.ts";
import { readTokensFrom, TERMINAL_FONT_TOKEN, terminalThemeFromTokens } from "../lib/terminal/theme.ts";
import { TerminalView } from "../terminal/TerminalView.tsx";
import "../terminal/terminal.css";

/** Follows `data-theme` on `<html>` and reads the terminal colors from the tokens again. */
function useTokenTheme() {
  const read = () => {
    const tokens = readTokensFrom(document.documentElement);
    return { theme: terminalThemeFromTokens(tokens), font: tokens(TERMINAL_FONT_TOKEN).trim() };
  };
  const [current, setCurrent] = createSignal(read());
  onSettled(() => {
    const observer = new MutationObserver(() => setCurrent(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  });
  return current;
}

export function LoginTerminal(props: { readonly tool: LoginTool; readonly onClose: () => void }): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  const onboarding = useOnboarding();
  const terminals = createTerminals(ade.client);
  const tokens = useTokenTheme();
  const [terminalId, setTerminalId] = createSignal<string | undefined>(undefined);
  const command = loginCommand(props.tool, onboarding.settings.state.providers?.claude.path);
  let disposed = false;

  onSettled(() => {
    void terminals.create().then((id) => {
      if (id === undefined) return;
      if (disposed) {
        void terminals.close(id);
        return;
      }
      setTerminalId(id);
      terminals.write(id, `${command}\r`);
    });

    // Quiet checks (no "verificando" flicker): the store only changes once the tool is signed in.
    const api = onboarding.settings.api;
    const timer = setInterval(() => {
      if (api === undefined) return;
      const check =
        props.tool === "claude"
          ? api.providers(true).then((status) => status.claude.installed && status.claude.loggedIn)
          : api.githubStatus().then((status) => status.source !== null && status.login !== undefined);
      check.then(
        (signedIn) => {
          if (signedIn && !disposed) void onboarding.recheck();
        },
        () => {},
      );
    }, LOGIN_POLL_MS);
    return () => clearInterval(timer);
  });

  onCleanup(() => {
    disposed = true;
    const id = terminalId();
    if (id !== undefined) void terminals.close(id);
  });

  return (
    <div class="ob-term">
      <div class="ob-term-head">
        <span class="cap mono ellipsis">{command}</span>
        <span class="ob-term-spacer" />
        <IconButton size="sm" icon="x" label={i18n.t("onboarding.tools.closeTerminal")} onClick={props.onClose} />
      </div>
      <TerminalsProvider terminals={terminals}>
        <Show
          when={terminalId()}
          fallback={
            <p class="cap ob-term-wait" role="status">
              <Show when={terminals.failure() !== undefined} fallback={i18n.t("onboarding.tools.openingTerminal")}>
                {i18n.t("onboarding.tools.terminalFailed")}
              </Show>
            </p>
          }
        >
          {(id) => (
            <TerminalView
              terminalId={id()}
              cwd=""
              active
              theme={tokens().theme}
              fontFamily={tokens().font}
              labels={{
                input: i18n.t("terminal.input", { title: command }),
                scrollbar: i18n.t("terminal.scrollback", { title: command }),
              }}
              loadFailedText={i18n.t("terminal.loadFailed")}
            />
          )}
        </Show>
      </TerminalsProvider>
    </div>
  );
}
