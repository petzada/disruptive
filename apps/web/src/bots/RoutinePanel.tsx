import { IconButton } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, onCleanup, Show } from "solid-js";

/** Abaixo desta largura o painel vira folha inteira e modal (mesmo corte das outras telas de bots). */
export const NARROW_QUERY = "(max-width: 900px)";
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Mantém o Tab dentro de `root`: do último volta ao primeiro e, com Shift, do primeiro vai ao último. */
export function trapTab(event: KeyboardEvent, root: HTMLElement) {
  const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest("[hidden]"));
  const first = items[0],
    last = items.at(-1);
  if (!first || !last) {
    event.preventDefault();
    return;
  }
  const active = document.activeElement;
  const inside = active instanceof Node && root.contains(active);
  if (event.shiftKey && (active === first || !inside)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !inside)) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Painel lateral de detalhe (design/screens/09-tarefas-agendadas.html, estado `detalhe`: `.kdetail` ao lado da
 * tabela). Em tela larga é um painel não modal: a lista continua usável e a página cuida do foco (entra no título
 * ao abrir, volta ao item da lista ao fechar). Em tela estreita cobre a página como folha inteira, vira diálogo
 * modal e prende o Tab. `Esc` fecha nos dois casos.
 */
export function RoutinePanel(props: {
  id: string;
  titleId: string;
  title: JSX.Element;
  subtitle?: JSX.Element | undefined;
  closeLabel: string;
  onClose: () => void;
  children: JSX.Element;
}) {
  const media = typeof matchMedia === "function" ? matchMedia(NARROW_QUERY) : undefined;
  const [narrow, setNarrow] = createSignal(media?.matches === true);
  const sync = (event: MediaQueryListEvent) => setNarrow(event.matches);
  media?.addEventListener("change", sync);
  onCleanup(() => media?.removeEventListener("change", sync));
  const keys = (event: KeyboardEvent & { currentTarget: HTMLElement }) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    } else if (event.key === "Tab" && narrow()) trapTab(event, event.currentTarget);
  };
  const content = () => (
    <>
      <div class="rt-detail-head">
        <div class="rt-detail-who">
          <h2 id={props.titleId} tabindex={-1}>
            {props.title}
          </h2>
          {props.subtitle}
        </div>
        <IconButton icon="x" size="sm" label={props.closeLabel} tooltip={false} onClick={() => props.onClose()} />
      </div>
      {props.children}
    </>
  );
  return (
    <Show
      when={narrow()}
      fallback={
        <aside id={props.id} class="rt-detail" aria-labelledby={props.titleId} onKeyDown={keys}>
          {content()}
        </aside>
      }
    >
      <div
        id={props.id}
        class="rt-detail is-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={props.titleId}
        onKeyDown={keys}
      >
        {content()}
      </div>
    </Show>
  );
}
