import { Select as KSelect } from "@kobalte/core/select";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, createUniqueId, Show } from "solid-js";
import { Field, type FieldMessageProps } from "../field/index.ts";
import { Icon, type IconName } from "../icon/index.ts";

export interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly icon?: IconName;
  /** Gray detail at the end of the row ("no limite até 16h"). */
  readonly detail?: string;
  readonly disabled?: boolean;
}

export interface SelectProps extends FieldMessageProps {
  readonly options: readonly SelectOption[];
  /** Selected value (controlled). */
  readonly value?: string | undefined;
  readonly defaultValue?: string | undefined;
  readonly onChange?: ((value: string) => void) | undefined;
  /** Shown while nothing is chosen, in gray. */
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly name?: string | undefined;
  /** Accessible name when there is no visible label. */
  readonly "aria-label"?: string | undefined;
  readonly class?: JSX.ClassValue | undefined;
}

/**
 * Select (Kobalte): a secondary button with the value and a chevron, opening a menu of options
 * (design: seletor do editor de perfil e item de menu). Arrows move, Enter or Space picks, Esc closes,
 * typing jumps to an option.
 */
export function Select(props: SelectProps): JSX.Element {
  const generated = createUniqueId();
  const triggerId = `select-${generated}`;
  const messageId = `${triggerId}-msg`;
  const byValue = (value: string | undefined): SelectOption | undefined =>
    value === undefined ? undefined : props.options.find((option) => option.value === value);
  // Always controlled for Kobalte: the prop when given, else our own state seeded by defaultValue.
  const [inner, setInner] = createSignal<string | undefined>(() => props.defaultValue);
  const selected = createMemo(() => byValue(props.value ?? inner()) ?? null);
  return (
    <Field
      controlId={triggerId}
      messageId={messageId}
      label={props.label}
      optional={props.optional}
      help={props.help}
      error={props.error}
      warning={props.warning}
    >
      <KSelect<SelectOption>
        class={["select-root", props.class]}
        options={[...props.options]}
        optionValue="value"
        optionTextValue="label"
        optionDisabled="disabled"
        value={selected()}
        onChange={(option: SelectOption | null) => {
          if (option === null) return;
          setInner(option.value);
          props.onChange?.(option.value);
        }}
        placeholder={props.placeholder ?? ""}
        disabled={props.disabled ?? false}
        {...(props.name === undefined ? {} : { name: props.name })}
        gutter={4}
        sameWidth
        disallowEmptySelection
        itemComponent={(item) => (
          <KSelect.Item item={item.item} class="nav-item">
            <Show when={item.item.rawValue.icon}>{(name) => <Icon name={name()} />}</Show>
            <KSelect.ItemLabel class="ellipsis">{item.item.rawValue.label}</KSelect.ItemLabel>
            <Show when={item.item.rawValue.detail}>{(detail) => <span class="count">{detail()}</span>}</Show>
            <KSelect.ItemIndicator class="chk">
              <Icon name="check" />
            </KSelect.ItemIndicator>
          </KSelect.Item>
        )}
      >
        <KSelect.Trigger
          id={triggerId}
          class={[
            "btn",
            "btn-sec",
            "select",
            { warn: props.error === undefined && props.warning !== undefined, err: props.error !== undefined },
          ]}
          aria-label={props["aria-label"]}
          aria-describedby={(props.error ?? props.warning ?? props.help) ? messageId : undefined}
        >
          <KSelect.Value<SelectOption> class="ellipsis">
            {(state) => (
              <>
                <Show when={state.selectedOption()?.icon}>{(name) => <Icon name={name()} />}</Show>
                <span class="ellipsis">{state.selectedOption()?.label}</span>
              </>
            )}
          </KSelect.Value>
          <KSelect.Icon class="chev">
            <Icon name="chevron-down" />
          </KSelect.Icon>
        </KSelect.Trigger>
        <KSelect.Portal>
          <KSelect.Content class="menu select-menu">
            <KSelect.Listbox class="select-listbox" />
          </KSelect.Content>
        </KSelect.Portal>
      </KSelect>
    </Field>
  );
}
