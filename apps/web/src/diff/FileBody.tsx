/**
 * The lines of one file in the diff (screen 11): unified or side by side, with light highlighting,
 * the comments anchored after their last line and the box to write a new one.
 *
 * Own renderer instead of `@pierre/diffs` (docs/08): the package (Apache-2.0) declares `react` and
 * `react-dom` as peer dependencies, which Bun installs, and it renders HTML strings into the page;
 * here the patch only becomes text nodes, and the highlighting is the timeline's (`highlight.ts`).
 *
 * Performance (spec m1/05: 5 mil linhas rolam sem travar): the rows are cut in chunks; a chunk only
 * mounts when it comes near the viewport (a placeholder of the same height until then) and stays
 * mounted after. The patch is untrusted text: it only becomes text nodes.
 *
 * Keyboard: the lines are a listbox. ↑/↓ move the cursor, Shift extends the selection, C or Enter
 * opens the comment box, Esc clears the selection. With the mouse: click a line number, Shift+click or
 * drag to extend, then "Comentar".
 */
import type { DiffFile, PrReviewCommentThread } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, IconButton, Textarea } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, onCleanup, onSettled, Show, Switch } from "solid-js";

import { anchorOf, type DiffComment, lineAnchor, selectionOf } from "../lib/diff/comments.ts";
import { type DiffLine, type ParsedPatch, parsePatch, splitRows, unifiedRows } from "../lib/diff/patch.ts";
import { highlight } from "../lib/thread/highlight.ts";
import { useDiffScreen } from "./context.ts";

/** Rows per lazily mounted chunk. */
export const CHUNK_ROWS = 100;

const PREFIX: Readonly<Record<DiffLine["kind"], string>> = { context: " ", add: "+", del: "−" };
const KIND_CLASS: Readonly<Record<DiffLine["kind"], string | undefined>> = { context: undefined, add: "a", del: "r" };

const extensionOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1);
};

const lineId = (path: string, index: number) => `diff-l-${encodeURIComponent(path)}-${index}`;

/** One line's code, highlighted as text nodes. */
function Code(props: { readonly text: string; readonly lang: string }): JSX.Element {
  const tokens = createMemo(() => highlight(props.text, props.lang));
  return (
    <span class="c">
      <For each={tokens()} keyed={false}>
        {(token) => <span class={token().kind === "plain" ? undefined : `tok-${token().kind}`}>{token().text}</span>}
      </For>
    </span>
  );
}

/**
 * A chunk of rows that is only in the DOM while it is near the viewport (virtualization by chunk):
 * away from it, an empty box keeps its last measured height, so the scroll does not jump. `keep`
 * holds it mounted (the open comment box is inside).
 */
function LazyChunk(props: {
  readonly rows: number;
  readonly eager: boolean;
  readonly keep: boolean;
  readonly children: JSX.Element;
}): JSX.Element {
  const [near, setNear] = createSignal(props.eager || typeof IntersectionObserver === "undefined");
  const [height, setHeight] = createSignal<number | undefined>(undefined);
  const mounted = () => near() || props.keep;
  let slot: HTMLDivElement | undefined;
  onSettled(() => {
    if (slot === undefined || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry === undefined) return;
        // Measure before unmounting, so the empty box has the real height (wrapped lines, comments).
        if (!entry.isIntersecting && slot !== undefined && mounted()) setHeight(slot.offsetHeight);
        setNear(entry.isIntersecting);
      },
      { rootMargin: "1500px 0px" },
    );
    observer.observe(slot);
    return () => observer.disconnect();
  });
  return (
    <div
      class="dchunk"
      style={
        mounted()
          ? undefined
          : { height: height() === undefined ? `calc(var(--leading-code) * ${props.rows})` : `${height()}px` }
      }
      ref={(element) => {
        slot = element;
      }}
    >
      <Show when={mounted()}>{props.children}</Show>
    </div>
  );
}

type DisplayComment = DiffComment & { readonly author?: string };
function CommentCard(props: { readonly comment: DisplayComment; readonly outdated?: boolean }): JSX.Element {
  const i18n = useI18n();
  const screen = useDiffScreen();
  const author = () => props.comment.author ?? i18n.t("diff.comment.you");
  const where = () =>
    i18n.t("diff.message.lines", {
      count: props.comment.end - props.comment.start + 1,
      start: props.comment.start,
      end: props.comment.end,
    });
  return (
    <div class="dcomment">
      <div class="who">
        <span class="avatar sm" aria-hidden="true">
          {author().charAt(0)}
        </span>
        <b>{author()}</b>
        <Show when={props.comment.end > 0}>
          <span class="cap">
            {props.comment.side === "old" ? `${where()} ${i18n.t("diff.message.oldSide")}` : where()}
          </span>
        </Show>
        <span class="who-spacer" />
        <Show when={props.comment.author === undefined}>
          <IconButton
            size="sm"
            icon="trash"
            label={i18n.t("diff.comment.remove")}
            onClick={() => screen.controller.removeComment(props.comment.id)}
          />
        </Show>
      </div>
      <Show when={props.outdated === true}>
        <p class="cap">{i18n.t("diff.comment.outdated")}</p>
      </Show>
      <p class="dcomment-text">{props.comment.text}</p>
    </div>
  );
}

function CommentBox(props: { readonly path: string; readonly parsed: ParsedPatch }): JSX.Element {
  const i18n = useI18n();
  const screen = useDiffScreen();
  const [text, setText] = createSignal("");
  const picked = createMemo(() => {
    const selection = screen.ui.selection;
    if (selection === undefined || selection.path !== props.path) return undefined;
    return selectionOf(props.parsed, selection.anchor, selection.focus);
  });
  const where = () => {
    const current = picked();
    if (current === undefined) return "";
    const lines = i18n.t("diff.message.lines", {
      count: current.end - current.start + 1,
      start: current.start,
      end: current.end,
    });
    return current.side === "old" ? `${lines} ${i18n.t("diff.message.oldSide")}` : lines;
  };
  const close = () =>
    screen.setUi((draft) => {
      draft.composing = false;
    });
  const save = () => {
    const current = picked();
    const value = text().trim();
    if (current === undefined || value === "") return;
    screen.controller.addComment({ path: props.path, ...current, text: value });
    setText("");
    screen.setUi((draft) => {
      draft.composing = false;
      draft.selection = undefined;
    });
  };
  let input: HTMLTextAreaElement | undefined;
  onSettled(() => {
    input?.focus();
  });
  return (
    <div class="dcomment composing">
      <Textarea
        rows={3}
        aria-label={i18n.t("diff.comment.label", { where: where() })}
        placeholder={i18n.t("diff.comment.placeholder")}
        value={text()}
        ref={(element: HTMLTextAreaElement) => {
          input = element;
        }}
        onInput={(event) => setText(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            save();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
      />
      <div class="acts">
        <span class="cap acts-hint">{i18n.t("diff.comment.hint", { where: where() })}</span>
        <Button variant="ghost" size="sm" onClick={close}>
          {i18n.t("diff.comment.cancel")}
        </Button>
        <Button variant="secondary" size="sm" disabled={text().trim() === ""} onClick={save}>
          {i18n.t("diff.comment.save")}
        </Button>
      </div>
    </div>
  );
}

/** "Comentar" under the selection, while the box is closed. */
function SelectionBar(): JSX.Element {
  const i18n = useI18n();
  const screen = useDiffScreen();
  return (
    <div class="dsel-bar">
      <Button variant="secondary" size="sm" icon="message" shortcut="C" onClick={() => screen.openComposer()}>
        {i18n.t("diff.comment.action")}
      </Button>
    </div>
  );
}

export interface FileBodyProps {
  readonly threads?: readonly PrReviewCommentThread[] | undefined;
  readonly file: DiffFile;
  readonly patch: string;
}

type Row =
  | { readonly kind: "hunk"; readonly header: string; readonly key: string }
  | { readonly kind: "line"; readonly line: DiffLine; readonly key: string }
  | {
      readonly kind: "pair";
      readonly left: DiffLine | undefined;
      readonly right: DiffLine | undefined;
      readonly key: string;
    };

export function FileBody(props: FileBodyProps): JSX.Element {
  const i18n = useI18n();
  const screen = useDiffScreen();
  const parsed = createMemo(() => parsePatch(props.patch));
  const lang = createMemo(() => extensionOf(props.file.path));
  const split = () => screen.ui.layout === "split";
  const rows = createMemo<Row[]>(() => (split() ? splitRows(parsed()) : unifiedRows(parsed())));
  const chunks = createMemo(() => {
    const list = rows();
    const out: Row[][] = [];
    for (let start = 0; start < list.length; start += CHUNK_ROWS) out.push(list.slice(start, start + CHUNK_ROWS));
    return out;
  });

  const comments = createMemo<DisplayComment[]>(() => {
    const drafts = screen.controller.state.comments.filter((item) => item.path === props.file.path);
    const published =
      props.threads?.flatMap((thread) =>
        thread.comments.map((c) => ({
          id: `github:${c.id}`,
          path: thread.path,
          side: thread.side === "LEFT" ? ("old" as const) : ("new" as const),
          start: thread.line ?? 0,
          end: thread.line ?? 0,
          excerpt: "",
          text: c.body,
          createdAt: c.createdAt,
          author: c.author,
        })),
      ) ?? [];
    return [...published, ...drafts];
  });
  const anchors = createMemo(() => new Set(parsed().lines.map(lineAnchor)));
  const commentsAt = createMemo(() => {
    const map = new Map<string, DisplayComment[]>();
    for (const comment of comments()) {
      const key = anchorOf(comment);
      map.set(key, [...(map.get(key) ?? []), comment]);
    }
    return map;
  });
  const outdated = createMemo(() => comments().filter((comment) => !anchors().has(anchorOf(comment))));

  const selection = createMemo(() => {
    const current = screen.ui.selection;
    return current !== undefined && current.path === props.file.path ? current : undefined;
  });
  const inSelection = (index: number | undefined) => {
    const current = selection();
    if (current === undefined || index === undefined) return false;
    return index >= Math.min(current.anchor, current.focus) && index <= Math.max(current.anchor, current.focus);
  };
  /** The row index of the last selected line: the comment box and "Comentar" go after it. */
  const selectionEnd = createMemo(() => {
    const current = selection();
    if (current === undefined) return undefined;
    return Math.max(current.anchor, current.focus);
  });
  const endsHere = (row: Row): boolean => {
    const end = selectionEnd();
    if (end === undefined) return false;
    if (row.kind === "line") return row.line.index === end;
    if (row.kind === "pair") {
      // Side by side: after the row that holds the last selected line, on either side.
      return row.left?.index === end || row.right?.index === end;
    }
    return false;
  };
  const rowComments = (row: Row): DisplayComment[] => {
    if (row.kind === "line") return commentsAt().get(lineAnchor(row.line)) ?? [];
    if (row.kind === "pair") {
      const left = row.left === undefined ? [] : (commentsAt().get(lineAnchor(row.left)) ?? []);
      const right =
        row.right === undefined || row.right === row.left ? [] : (commentsAt().get(lineAnchor(row.right)) ?? []);
      return [...left, ...right];
    }
    return [];
  };

  // Mouse selection: press on a line number, drag or Shift+click to extend.
  let dragging = false;
  const stopDrag = () => {
    dragging = false;
  };
  window.addEventListener("pointerup", stopDrag);
  onCleanup(() => window.removeEventListener("pointerup", stopDrag));

  const pick = (index: number, extend: boolean) => {
    screen.setUi((draft) => {
      const current = draft.selection;
      if (extend && current !== undefined && current.path === props.file.path) current.focus = index;
      else draft.selection = { path: props.file.path, anchor: index, focus: index };
      draft.composing = false;
      draft.selected = props.file.path;
    });
  };
  const onGutterDown = (event: PointerEvent, index: number | undefined) => {
    if (index === undefined || event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    pick(index, event.shiftKey);
    container?.focus({ preventScroll: true });
  };
  const onRowEnter = (index: number | undefined) => {
    if (!dragging || index === undefined) return;
    screen.setUi((draft) => {
      if (draft.selection !== undefined && draft.selection.path === props.file.path) draft.selection.focus = index;
    });
  };

  let container: HTMLDivElement | undefined;
  const cursor = () => selection()?.focus;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const total = parsed().lines.length;
    if (total === 0) return;
    const move = (to: number) => {
      const index = Math.min(total - 1, Math.max(0, to));
      pick(index, event.shiftKey);
      requestAnimationFrame(() =>
        document.getElementById(lineId(props.file.path, index))?.scrollIntoView({ block: "nearest" }),
      );
    };
    const current = cursor();
    switch (event.key) {
      case "ArrowDown":
        move(current === undefined ? 0 : current + 1);
        break;
      case "ArrowUp":
        move(current === undefined ? 0 : current - 1);
        break;
      case "PageDown":
        move((current ?? 0) + 20);
        break;
      case "PageUp":
        move((current ?? 0) - 20);
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move(total - 1);
        break;
      case "Enter":
      case "c":
        if (current === undefined) return;
        screen.openComposer();
        break;
      case "Escape":
        if (selection() === undefined) return;
        screen.setUi((draft) => {
          draft.selection = undefined;
          draft.composing = false;
        });
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const LineCells = (cell: { readonly line: DiffLine | undefined; readonly both: boolean }) => (
    <Show
      when={cell.line}
      fallback={
        <>
          <span class="n" />
          <span class="s" />
          <span class="c" />
        </>
      }
    >
      {(line) => (
        <>
          <Show when={cell.both}>
            <span class="n" onPointerDown={(event) => onGutterDown(event, line().index)}>
              {line().oldNo ?? ""}
            </span>
          </Show>
          <span class="n" onPointerDown={(event) => onGutterDown(event, line().index)}>
            {cell.both ? (line().newNo ?? "") : (line().newNo ?? line().oldNo ?? "")}
          </span>
          <span class="s" aria-hidden="true">
            {PREFIX[line().kind]}
          </span>
          <Code text={line().text} lang={lang()} />
        </>
      )}
    </Show>
  );

  /** One half of a side-by-side row. A kept line shows on both halves; only the left one is an option. */
  const SplitCell = (cell: { readonly line: DiffLine | undefined; readonly mirror: boolean }) => (
    <Show
      when={cell.line !== undefined && !cell.mirror ? cell.line : undefined}
      fallback={
        <div
          class={[
            "dl",
            cell.line === undefined ? "blank" : KIND_CLASS[cell.line.kind],
            { sel: inSelection(cell.line?.index) },
          ]}
          role="presentation"
          onPointerEnter={() => onRowEnter(cell.line?.index)}
        >
          <LineCells line={cell.line} both={false} />
        </div>
      }
    >
      {(line) => (
        <div
          id={lineId(props.file.path, line().index)}
          class={[
            "dl",
            KIND_CLASS[line().kind],
            { sel: inSelection(line().index), "is-cursor": cursor() === line().index },
          ]}
          role="option"
          tabindex={-1}
          aria-selected={inSelection(line().index) ? "true" : "false"}
          onPointerEnter={() => onRowEnter(line().index)}
        >
          <LineCells line={line()} both={false} />
        </div>
      )}
    </Show>
  );

  const After = (after: { readonly row: Row }) => (
    <>
      <For each={rowComments(after.row)} keyed={(comment) => comment.id}>
        {(comment) => <CommentCard comment={comment()} />}
      </For>
      <Show when={endsHere(after.row)}>
        <Show when={screen.ui.composing} fallback={<SelectionBar />}>
          <CommentBox path={props.file.path} parsed={parsed()} />
        </Show>
      </Show>
    </>
  );

  return (
    <div class={["dbody", { wrap: screen.ui.wrap, split: split() }]}>
      <For each={outdated()} keyed={(comment) => comment.id}>
        {(comment) => <CommentCard comment={comment()} outdated />}
      </For>
      <Show when={parsed().lines.length > 0} fallback={<p class="dnote cap">{i18n.t("diff.noLines")}</p>}>
        <div
          class="dlines"
          role="listbox"
          aria-multiselectable="true"
          aria-label={i18n.t("diff.linesLabel", { path: props.file.path })}
          aria-activedescendant={cursor() === undefined ? undefined : lineId(props.file.path, cursor() ?? 0)}
          tabindex={0}
          ref={(element) => {
            container = element;
          }}
          onKeyDown={onKeyDown}
        >
          <For each={chunks()} keyed={false}>
            {(chunk, index) => (
              <LazyChunk rows={chunk().length} eager={index === 0} keep={screen.ui.composing && chunk().some(endsHere)}>
                <For each={chunk()} keyed={(row) => row.key}>
                  {(row) => (
                    <Switch>
                      <Match when={row().kind === "hunk" ? (row() as Extract<Row, { kind: "hunk" }>) : undefined}>
                        {(hunk) => (
                          <div class="dhunk" role="presentation">
                            {hunk().header}
                          </div>
                        )}
                      </Match>
                      <Match when={row().kind === "line" ? (row() as Extract<Row, { kind: "line" }>) : undefined}>
                        {(item) => (
                          <>
                            <div
                              id={lineId(props.file.path, item().line.index)}
                              class={[
                                "dl",
                                KIND_CLASS[item().line.kind],
                                {
                                  sel: inSelection(item().line.index),
                                  "is-cursor": cursor() === item().line.index,
                                },
                              ]}
                              role="option"
                              tabindex={-1}
                              aria-selected={inSelection(item().line.index) ? "true" : "false"}
                              onPointerEnter={() => onRowEnter(item().line.index)}
                            >
                              <LineCells line={item().line} both />
                            </div>
                            <After row={item()} />
                          </>
                        )}
                      </Match>
                      <Match when={row().kind === "pair" ? (row() as Extract<Row, { kind: "pair" }>) : undefined}>
                        {(pair) => (
                          <>
                            <div class="dl-pair" role="presentation">
                              <SplitCell line={pair().left} mirror={false} />
                              <SplitCell line={pair().right} mirror={pair().right === pair().left} />
                            </div>
                            <After row={pair()} />
                          </>
                        )}
                      </Match>
                    </Switch>
                  )}
                </For>
              </LazyChunk>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
