import { createSignal } from "solid-js";
import { Switch } from "../../src/switch/index.ts";
import { mount } from "./mount.tsx";

export function mountSwitch(options: { disabled?: boolean } = {}) {
  const [checked, setChecked] = createSignal(false);
  const changes: boolean[] = [];
  const mounted = mount(() => (
    <Switch
      label="Rodar testes antes do commit"
      description="Vale para todas as threads"
      checked={checked()}
      disabled={options.disabled ?? false}
      onChange={(value) => {
        changes.push(value);
        setChecked(value);
      }}
    />
  ));
  return { ...mounted, checked, changes };
}
