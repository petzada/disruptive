import { createSignal } from "solid-js";
import { SplitPane, type SplitPaneProps } from "../../src/split-pane/index.ts";
import { mount } from "./mount.tsx";

type Options = Partial<Pick<SplitPaneProps, "storageKey" | "sized" | "orientation" | "defaultSize">>;

export function mountSplit(options: Options = {}) {
  const ends: number[] = [];
  const mounted = mount(() => (
    <SplitPane
      label="Redimensionar painel"
      min={200}
      max={500}
      step={10}
      defaultSize={options.defaultSize ?? 300}
      storageKey={options.storageKey}
      sized={options.sized}
      orientation={options.orientation}
      onResizeEnd={(size) => ends.push(size)}
      start={<div>sidebar</div>}
      end={<div>conversa</div>}
    />
  ));
  return { ...mounted, ends };
}

export function mountControlledSplit() {
  const [size, setSize] = createSignal(300);
  const asked: number[] = [];
  const mounted = mount(() => (
    <SplitPane
      label="Redimensionar painel"
      min={200}
      max={500}
      step={10}
      size={size()}
      onResize={(next) => asked.push(next)}
      start={<div>a</div>}
      end={<div>b</div>}
    />
  ));
  return { ...mounted, asked, setSize };
}
