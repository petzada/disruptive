/**
 * The "+" under the composer (design/guide-composer.html, "Menu do +"): the permission mode of this
 * thread (ADR 0003 §Permissão: Automático or Pular permissões; spec m1/04: bypass in alert color).
 * The menu marks the project's default; off the default, the "+" gets an amber dot and its hint
 * says which mode is on. Turning bypass on asks first (`Dialog`); going back to Automático does not.
 *
 * Orchestration ("Modo") is M5 and not in this menu yet.
 */
import type { PermissionMode } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, Dialog, Menu, MenuCheckboxItem, MenuContent, MenuGroup, MenuTrigger } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal } from "solid-js";

import { permissionStep } from "../lib/thread/approvals.ts";

export interface PermissionMenuProps {
  /** Mode of the thread. */
  readonly mode: PermissionMode;
  /** Default of the project (`permissionModeDefault`), when known. */
  readonly projectDefault?: PermissionMode | undefined;
  readonly disabled?: boolean | undefined;
  /** Calls `thread.setPermissionMode`. Resolves true when it changed. */
  readonly onChange: (mode: PermissionMode) => Promise<boolean>;
  /** Open state, when the owner opens it (`/model`, `/permissions`). Default: the menu's own. */
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
}

export function PermissionMenu(props: PermissionMenuProps): JSX.Element {
  const i18n = useI18n();
  // Always controlled: by the owner when it passes `open`, else by itself.
  const [ownOpen, setOwnOpen] = createSignal(false);
  const menuOpen = () => props.open ?? ownOpen();
  const setMenuOpen = (open: boolean) => {
    setOwnOpen(open);
    props.onOpenChange?.(open);
  };
  const [confirming, setConfirming] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const label = (mode: PermissionMode) =>
    mode === "bypass" ? i18n.t("thread.permission.bypass") : i18n.t("thread.permission.auto");
  const offDefault = createMemo(() => props.projectDefault !== undefined && props.mode !== props.projectDefault);
  const hint = createMemo(() =>
    offDefault()
      ? i18n.t("thread.permission.offDefault", { mode: label(props.mode) })
      : i18n.t("thread.permission.current", { mode: label(props.mode) }),
  );
  const isDefault = (mode: PermissionMode) =>
    props.projectDefault === mode ? i18n.t("thread.permission.default") : undefined;

  const pick = (mode: PermissionMode) => {
    if (saving()) return;
    const step = permissionStep(props.mode, mode);
    if (step === "confirm") setConfirming(true);
    else if (step === "apply") void apply(mode);
  };

  const apply = async (mode: PermissionMode) => {
    setSaving(true);
    try {
      await props.onChange(mode);
    } finally {
      setSaving(false);
      setConfirming(false);
    }
  };

  return (
    <>
      <Menu placement="top-end" open={menuOpen()} onOpenChange={setMenuOpen}>
        <MenuTrigger
          variant="ghost"
          size="sm"
          icon="plus"
          class={["btn-icon", "plus", { dot: offDefault(), bypass: props.mode === "bypass" }]}
          aria-label={i18n.t("thread.permission.trigger")}
          title={hint()}
          disabled={props.disabled === true}
          data-permission-mode={props.mode}
        />
        <MenuContent class="permission-menu">
          <MenuGroup label={i18n.t("thread.permission.group")}>
            <MenuCheckboxItem
              icon="shield-check"
              detail={isDefault("auto")}
              checked={props.mode === "auto"}
              closeOnSelect
              onChange={() => pick("auto")}
            >
              {label("auto")}
            </MenuCheckboxItem>
            <MenuCheckboxItem
              icon="shield-off"
              class="warn-item"
              detail={isDefault("bypass")}
              checked={props.mode === "bypass"}
              closeOnSelect
              onChange={() => pick("bypass")}
            >
              {label("bypass")}
            </MenuCheckboxItem>
          </MenuGroup>
        </MenuContent>
      </Menu>
      <BypassConfirm
        open={confirming()}
        saving={saving()}
        onCancel={() => setConfirming(false)}
        onConfirm={() => void apply("bypass")}
      />
    </>
  );
}

export interface BypassConfirmProps {
  readonly open: boolean;
  /** The change is going: the buttons wait and Esc does not close. */
  readonly saving: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/** "Pular as permissões nesta thread?": what bypass lets the agent do, Cancelar first. */
export function BypassConfirm(props: BypassConfirmProps): JSX.Element {
  const i18n = useI18n();
  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && !props.saving) props.onCancel();
      }}
      dismissible={!props.saving}
      title={i18n.t("thread.permission.confirm.title")}
      description={i18n.t("thread.permission.confirm.description")}
      actions={
        <>
          <Button variant="secondary" disabled={props.saving} onClick={() => props.onCancel()}>
            {i18n.t("thread.permission.confirm.cancel")}
          </Button>
          <Button variant="danger" loading={props.saving} onClick={() => props.onConfirm()}>
            {i18n.t("thread.permission.confirm.confirm")}
          </Button>
        </>
      }
    />
  );
}
