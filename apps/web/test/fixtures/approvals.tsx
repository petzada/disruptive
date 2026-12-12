import type { Approval, PermissionMode } from "@disruptive/contracts";
import { I18nProvider } from "@disruptive/i18n";
import { createSignal } from "solid-js";

import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import type { Failure } from "../../src/lib/projects/store.ts";
import type { Decision } from "../../src/lib/thread/store.ts";
import { ApprovalCard } from "../../src/thread/ApprovalCard.tsx";
import { PermissionMenu } from "../../src/thread/PermissionMenu.tsx";

/** The approval card over a request the test can change, recording what it decides. */
export function mountCard(initial: Approval, options: { live?: boolean; offline?: boolean } = {}) {
  const [approval, setApproval] = createSignal<Approval | undefined>(initial);
  const [live, setLive] = createSignal(options.live ?? true);
  const decisions: { approvalId: string; decision: Decision }[] = [];
  let reply: Failure | undefined;
  let release: (() => void) | undefined;
  let hold = false;
  const onDecide = async (approvalId: string, decision: Decision) => {
    decisions.push({ approvalId, decision });
    if (hold) await new Promise<void>((resolve) => (release = resolve));
    return reply;
  };
  const mounted = mount(() => (
    <I18nProvider locale="pt-BR">
      <ApprovalCard
        approval={approval()}
        approvalId={initial.id}
        live={live()}
        offline={options.offline}
        onDecide={onDecide}
      />
    </I18nProvider>
  ));
  return {
    ...mounted,
    decisions,
    setApproval,
    setLive,
    failNext: (failure: Failure) => {
      reply = failure;
    },
    holdNext: () => {
      hold = true;
    },
    release: () => {
      hold = false;
      release?.();
    },
  };
}

/** The "+" of the permissions, recording the modes it sets. */
export function mountPermissionMenu(mode: PermissionMode, projectDefault: PermissionMode | undefined) {
  const [current, setCurrent] = createSignal<PermissionMode>(mode);
  const changes: PermissionMode[] = [];
  const onChange = async (next: PermissionMode) => {
    changes.push(next);
    setCurrent(next);
    return true;
  };
  const mounted = mount(() => (
    <I18nProvider locale="pt-BR">
      <PermissionMenu mode={current()} projectDefault={projectDefault} onChange={onChange} />
    </I18nProvider>
  ));
  return { ...mounted, changes, current };
}
