import { createSignal } from "solid-js";
import type { BotColor, Presence } from "../../src/avatar/index.ts";
import { type BotAccessory, BotFace, type BotFaceSize } from "../../src/bot-face/index.ts";
import { mount } from "./mount.tsx";

export function mountBotFace(initial: {
  color: BotColor;
  accessory: BotAccessory;
  state?: Presence;
  size?: BotFaceSize;
  label?: string;
  decorative?: boolean;
}) {
  const [color, setColor] = createSignal<BotColor>(initial.color);
  const [accessory, setAccessory] = createSignal<BotAccessory>(initial.accessory);
  const [state, setState] = createSignal<Presence>(initial.state ?? "free");
  const [size, setSize] = createSignal<BotFaceSize>(initial.size ?? "md");
  const mounted = mount(() => (
    <BotFace
      color={color()}
      accessory={accessory()}
      state={state()}
      size={size()}
      label={initial.label}
      decorative={initial.decorative}
    />
  ));
  return { ...mounted, setColor, setAccessory, setState, setSize };
}
