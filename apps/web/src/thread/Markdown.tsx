/**
 * Renders the agent's Markdown (`lib/thread/markdown.ts`) as Solid elements: never `innerHTML`, so
 * the text of the agent cannot inject markup. Blocks are indexed (`keyed={false}`): while the text
 * streams, only the last block changes and the others stay as they are.
 */
import type { JSX } from "@solidjs/web";
import { createMemo, For, Match, Show, Switch } from "solid-js";

import { type Inline, type MdBlock, parseMarkdown } from "../lib/thread/markdown.ts";
import { CodeBlock } from "./CodeBlock.tsx";

function Inlines(props: { readonly nodes: ReadonlyArray<Inline> }): JSX.Element {
  return (
    <For each={props.nodes} keyed={false}>
      {(node) => (
        <Switch>
          <Match when={node().type === "text" ? (node() as Extract<Inline, { type: "text" }>) : undefined}>
            {(text) => <>{text().text}</>}
          </Match>
          <Match when={node().type === "code" ? (node() as Extract<Inline, { type: "code" }>) : undefined}>
            {(code) => <code class="inline">{code().text}</code>}
          </Match>
          <Match when={node().type === "strong" ? (node() as Extract<Inline, { type: "strong" }>) : undefined}>
            {(strong) => (
              <strong>
                <Inlines nodes={strong().children} />
              </strong>
            )}
          </Match>
          <Match when={node().type === "em" ? (node() as Extract<Inline, { type: "em" }>) : undefined}>
            {(em) => (
              <em>
                <Inlines nodes={em().children} />
              </em>
            )}
          </Match>
          <Match when={node().type === "del" ? (node() as Extract<Inline, { type: "del" }>) : undefined}>
            {(del) => (
              <del>
                <Inlines nodes={del().children} />
              </del>
            )}
          </Match>
          <Match when={node().type === "link" ? (node() as Extract<Inline, { type: "link" }>) : undefined}>
            {(link) => (
              <a href={link().href} target="_blank" rel="noreferrer noopener">
                <Inlines nodes={link().children} />
              </a>
            )}
          </Match>
          <Match when={node().type === "br"}>
            <br />
          </Match>
        </Switch>
      )}
    </For>
  );
}

const narrow = <T extends MdBlock["type"]>(block: MdBlock, type: T): Extract<MdBlock, { type: T }> | undefined =>
  block.type === type ? (block as Extract<MdBlock, { type: T }>) : undefined;

function Heading(props: { readonly level: number; readonly children: JSX.Element }): JSX.Element {
  return (
    <Switch fallback={<h6>{props.children}</h6>}>
      <Match when={props.level === 1}>
        <h1>{props.children}</h1>
      </Match>
      <Match when={props.level === 2}>
        <h2>{props.children}</h2>
      </Match>
      <Match when={props.level === 3}>
        <h3>{props.children}</h3>
      </Match>
      <Match when={props.level === 4}>
        <h4>{props.children}</h4>
      </Match>
      <Match when={props.level === 5}>
        <h5>{props.children}</h5>
      </Match>
    </Switch>
  );
}

function Block(props: { readonly block: MdBlock; readonly caret: boolean }): JSX.Element {
  return (
    <Switch>
      <Match when={narrow(props.block, "paragraph")}>
        {(paragraph) => (
          <p>
            <Inlines nodes={paragraph().children} />
            <Show when={props.caret}>
              <span class="caret" aria-hidden="true" />
            </Show>
          </p>
        )}
      </Match>
      <Match when={narrow(props.block, "heading")}>
        {(heading) => (
          <Heading level={heading().level}>
            <Inlines nodes={heading().children} />
          </Heading>
        )}
      </Match>
      <Match when={narrow(props.block, "code")}>{(code) => <CodeBlock code={code().text} lang={code().lang} />}</Match>
      <Match when={narrow(props.block, "quote")}>
        {(quote) => (
          <blockquote>
            <Blocks blocks={quote().children} caret={false} />
          </blockquote>
        )}
      </Match>
      <Match when={narrow(props.block, "list")}>
        {(list) => (
          <Show
            when={list().ordered}
            fallback={
              <ul>
                <For each={list().items} keyed={false}>
                  {(item) => (
                    <li>
                      <Inlines nodes={item()} />
                    </li>
                  )}
                </For>
              </ul>
            }
          >
            <ol start={list().start}>
              <For each={list().items} keyed={false}>
                {(item) => (
                  <li>
                    <Inlines nodes={item()} />
                  </li>
                )}
              </For>
            </ol>
          </Show>
        )}
      </Match>
      <Match when={narrow(props.block, "table")}>
        {(table) => (
          <table>
            <thead>
              <tr>
                <For each={table().head} keyed={false}>
                  {(cell) => (
                    <th scope="col">
                      <Inlines nodes={cell()} />
                    </th>
                  )}
                </For>
              </tr>
            </thead>
            <tbody>
              <For each={table().rows} keyed={false}>
                {(row) => (
                  <tr>
                    <For each={row()} keyed={false}>
                      {(cell) => (
                        <td>
                          <Inlines nodes={cell()} />
                        </td>
                      )}
                    </For>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        )}
      </Match>
      <Match when={props.block.type === "rule"}>
        <hr />
      </Match>
    </Switch>
  );
}

function Blocks(props: { readonly blocks: ReadonlyArray<MdBlock>; readonly caret: boolean }): JSX.Element {
  return (
    <For each={props.blocks} keyed={false}>
      {(block, index) => <Block block={block()} caret={props.caret && index === props.blocks.length - 1} />}
    </For>
  );
}

export interface MarkdownProps {
  readonly text: string;
  /** Still streaming: a caret blinks at the end of the last paragraph. */
  readonly streaming?: boolean | undefined;
}

export function Markdown(props: MarkdownProps): JSX.Element {
  const blocks = createMemo(() => parseMarkdown(props.text));
  return (
    <div class="md">
      <Blocks blocks={blocks()} caret={props.streaming === true} />
      <Show when={props.streaming === true && blocks()[blocks().length - 1]?.type !== "paragraph"}>
        <span class="caret" aria-hidden="true" />
      </Show>
    </div>
  );
}
