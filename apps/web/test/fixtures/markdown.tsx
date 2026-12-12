import { createSignal } from "solid-js";

import { flush, mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { Markdown } from "../../src/thread/Markdown.tsx";

/** Markdown over a text the test grows, like a streamed answer. */
export function mountMarkdown(initial: string) {
  const [text, setText] = createSignal(initial);
  const [streaming, setStreaming] = createSignal(true);
  const mounted = mount(() => <Markdown text={text()} streaming={streaming()} />);
  return {
    ...mounted,
    set: (value: string, live = true) => {
      setText(value);
      setStreaming(live);
      flush();
    },
  };
}
