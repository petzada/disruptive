/**
 * Code block of the timeline (design/guide-mensagem.html §Código): header with the language or the
 * file, Copiar (becomes "Copiado" for 2 s without changing size), light highlighting, and blocks
 * longer than 12 lines come collapsed with "Mostrar tudo (N linhas)".
 */
import { useI18n } from "@disruptive/i18n";
import { Button } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import { highlight } from "../lib/thread/highlight.ts";

/** Lines shown before "Mostrar tudo". */
export const CODE_PREVIEW_LINES = 12;

export interface CodeBlockProps {
  readonly code: string;
  readonly lang?: string | undefined;
  /** Header text: the file path or the language. Defaults to the language. */
  readonly label?: string | undefined;
}

export function CodeBlock(props: CodeBlockProps): JSX.Element {
  const i18n = useI18n();
  const [copied, setCopied] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  const tokens = createMemo(() => highlight(props.code, props.lang ?? ""));
  const lineCount = createMemo(() => props.code.split("\n").length);
  const long = createMemo(() => lineCount() > CODE_PREVIEW_LINES);
  const header = () => props.label ?? props.lang ?? "";

  const copy = () => {
    void navigator.clipboard?.writeText(props.code).then(
      () => {
        setCopied(true);
        clearTimeout(timer);
        timer = setTimeout(() => setCopied(false), 2000);
      },
      () => {
        // No clipboard permission: nothing to show, the text is still selectable.
      },
    );
  };

  return (
    <div class={["codeblock", { collapsed: long() && !expanded() }]}>
      <div class="cb-head">
        <span class="cb-lang">{header()}</span>
        <Button
          variant="ghost"
          size="sm"
          class="cb-copy"
          icon={copied() ? "check" : "copy"}
          aria-label={i18n.t("thread.code.copyLabel")}
          onClick={copy}
        >
          {copied() ? i18n.t("thread.code.copied") : i18n.t("thread.code.copy")}
        </Button>
      </div>
      <pre>
        <code>
          <For each={tokens()} keyed={false}>
            {(token) => (
              <span class={token().kind === "plain" ? undefined : `tok-${token().kind}`}>{token().text}</span>
            )}
          </For>
        </code>
      </pre>
      <Show when={long()}>
        <div class="cb-more">
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={expanded() ? "true" : "false"}
            onClick={() => setExpanded(!expanded())}
          >
            {expanded() ? i18n.t("thread.code.showLess") : i18n.t("thread.code.showAll", { count: lineCount() })}
          </Button>
        </div>
      </Show>
    </div>
  );
}
