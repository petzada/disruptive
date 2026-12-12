import { createSignal } from "solid-js";
import { Button } from "../../src/button/index.ts";
import { IconButton } from "../../src/icon-button/index.ts";
import { mount } from "./mount.tsx";

export function mountButtons(onClick: () => void) {
  const [loading, setLoading] = createSignal(false);
  const [pressed, setPressed] = createSignal(false);
  const mounted = mount(() => (
    <div>
      <Button class="b-pri" variant="primary" shortcut="Ctrl ↵" onClick={onClick} loading={loading()}>
        Aprovar
      </Button>
      <Button class="b-sec" size="sm" pressed={pressed()} onClick={() => setPressed((value) => !value)}>
        Perguntar antes
      </Button>
      <Button class="b-off" disabled onClick={onClick}>
        Negar
      </Button>
      <IconButton class="b-icon" icon="paperclip" label="Anexar" onClick={onClick} />
    </div>
  ));
  return { ...mounted, setLoading };
}
