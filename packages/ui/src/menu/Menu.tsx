import { DropdownMenu as KMenu } from "@kobalte/core/dropdown-menu";
import type { JSX } from "@solidjs/web";
import { omit, Show } from "solid-js";
import { withInjected } from "../base/events.ts";
import { Button, type ButtonProps } from "../button/index.ts";
import { Icon, type IconName } from "../icon/index.ts";
import { Kbd } from "../kbd/index.ts";

export type MenuPlacement = "bottom-start" | "bottom-end" | "top-start" | "top-end" | "right-start" | "left-start";

export interface MenuProps {
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly placement?: MenuPlacement;
  /** A `MenuTrigger` and a `MenuContent`. */
  readonly children: JSX.Element;
}

/**
 * Floating menu (Kobalte DropdownMenu): arrows move, Enter or Space picks, Esc closes and returns
 * focus to the trigger, typing jumps to an item. Compose with `MenuTrigger`, `MenuContent`,
 * `MenuItem`, `MenuCheckboxItem`, `MenuGroup` and `MenuSeparator`.
 */
export function Menu(props: MenuProps): JSX.Element {
  const state = omit(props, "children", "placement");
  return (
    <KMenu {...state} placement={props.placement ?? "bottom-start"} gutter={4}>
      {props.children}
    </KMenu>
  );
}

/** The button that opens the menu: a `Button` (same variants and sizes). */
export function MenuTrigger(props: ButtonProps): JSX.Element {
  return (
    <KMenu.Trigger
      as={(injected: Record<string, unknown>) => (
        <Button {...props} {...withInjected(injected, props as unknown as Record<string, unknown>)} />
      )}
    />
  );
}

export interface MenuContentProps {
  readonly class?: JSX.ClassValue;
  readonly children: JSX.Element;
}

export function MenuContent(props: MenuContentProps): JSX.Element {
  return (
    <KMenu.Portal>
      <KMenu.Content class={["menu", props.class]}>{props.children}</KMenu.Content>
    </KMenu.Portal>
  );
}

export interface MenuItemProps {
  readonly icon?: IconName | undefined;
  /** Gray detail at the end ("no limite até 16h", a count). */
  readonly detail?: string | undefined;
  /** Keyboard shortcut at the end. */
  readonly shortcut?: string | undefined;
  readonly disabled?: boolean;
  /** Red text: an item that deletes or ends something. */
  readonly destructive?: boolean;
  /** Text used for type-ahead when the label is not plain text. */
  readonly textValue?: string;
  readonly onSelect?: () => void;
  /** Extra classes of the item (`warn-item`: amber icon, for a risky choice like "Pular permissões"). */
  readonly class?: JSX.ClassValue;
  readonly children: JSX.Element;
}

function ItemContent(props: Omit<MenuItemProps, "onSelect" | "disabled" | "textValue" | "destructive">): JSX.Element {
  return (
    <>
      <Show when={props.icon}>{(name) => <Icon name={name()} />}</Show>
      <KMenu.ItemLabel class="ellipsis">{props.children}</KMenu.ItemLabel>
      <Show when={props.detail}>{(detail) => <span class="count">{detail()}</span>}</Show>
      <Show when={props.shortcut}>{(keys) => <Kbd>{keys()}</Kbd>}</Show>
    </>
  );
}

export function MenuItem(props: MenuItemProps): JSX.Element {
  const rest = omit(props, "icon", "detail", "shortcut", "destructive", "children", "class");
  return (
    <KMenu.Item {...rest} class={["nav-item", { "danger-item": props.destructive === true }, props.class]}>
      <ItemContent icon={props.icon} detail={props.detail} shortcut={props.shortcut}>
        {props.children}
      </ItemContent>
    </KMenu.Item>
  );
}

export interface MenuCheckboxItemProps extends Omit<MenuItemProps, "onSelect" | "destructive"> {
  readonly checked: boolean;
  readonly onChange?: (checked: boolean) => void;
  /** Close the menu after picking (a choice among options, like a mode). Default: stays open. */
  readonly closeOnSelect?: boolean;
}

/** Item with a ✓ at the end when chosen (role="menuitemcheckbox"). */
export function MenuCheckboxItem(props: MenuCheckboxItemProps): JSX.Element {
  const rest = omit(props, "icon", "detail", "shortcut", "children", "class");
  return (
    <KMenu.CheckboxItem {...rest} class={["nav-item", props.class]}>
      <ItemContent icon={props.icon} detail={props.detail} shortcut={props.shortcut}>
        {props.children}
      </ItemContent>
      <KMenu.ItemIndicator class="chk">
        <Icon name="check" />
      </KMenu.ItemIndicator>
    </KMenu.CheckboxItem>
  );
}

export interface MenuGroupProps {
  /** Small gray title above the group. */
  readonly label: JSX.Element;
  readonly children: JSX.Element;
}

export function MenuGroup(props: MenuGroupProps): JSX.Element {
  return (
    <KMenu.Group>
      <KMenu.GroupLabel class="grp">{props.label}</KMenu.GroupLabel>
      {props.children}
    </KMenu.Group>
  );
}

export function MenuSeparator(): JSX.Element {
  return <KMenu.Separator class="sep" />;
}
