/**
 * Pieces of the Ajustes screens (design/screens/12, 13 and 08): a section, a row with its text on the
 * left and the control on the right, a segmented choice ("scope") and a path field that saves on
 * Enter or when it loses focus.
 */
import { useI18n } from "@disruptive/i18n";
import { Button, Input, Textarea } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, For, Show } from "solid-js";

export function SetSection(props: { readonly title: string; readonly children?: JSX.Element }): JSX.Element {
  const id = `set-sec-${createUniqueId()}`;
  return (
    <section class="set-sec" aria-labelledby={id}>
      <h2 id={id}>{props.title}</h2>
      {props.children}
    </section>
  );
}

export interface SetRowProps {
  readonly title: string;
  readonly caption?: JSX.Element | undefined;
  /** Id of the title, for the control's `aria-labelledby`. */
  readonly titleId?: string;
  /** The control sits below the text instead of beside it (wide fields). */
  readonly stacked?: boolean;
  readonly children?: JSX.Element;
}

export function SetRow(props: SetRowProps): JSX.Element {
  return (
    <div class={["set-row", { stacked: props.stacked === true }]}>
      <div class="set-meta">
        <b id={props.titleId}>{props.title}</b>
        <Show when={props.caption}>{(caption) => <span class="cap">{caption()}</span>}</Show>
      </div>
      <div class="set-control">{props.children}</div>
    </div>
  );
}

export interface ScopeOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

/** Segmented choice: one pressed button. Saves on click. */
export function Scope<T extends string>(props: {
  readonly labelledBy: string;
  readonly options: ReadonlyArray<ScopeOption<T>>;
  readonly value: T | undefined;
  readonly onChange: (value: T) => void;
  readonly disabled?: boolean;
}): JSX.Element {
  return (
    <fieldset class="scope" aria-labelledby={props.labelledBy}>
      <For each={props.options}>
        {(option) => (
          <button
            type="button"
            aria-pressed={props.value === option.value ? "true" : "false"}
            disabled={props.disabled === true}
            onClick={() => {
              if (props.value !== option.value) props.onChange(option.value);
            }}
          >
            {option.label}
          </button>
        )}
      </For>
    </fieldset>
  );
}

export interface PathFieldProps {
  readonly labelledBy: string;
  /** Saved value; `null` means the default. */
  readonly value: string | null | undefined;
  /** What the default is on this PC (shown as the placeholder). */
  readonly fallback: string | undefined;
  readonly error?: string | undefined;
  readonly disabled?: boolean;
  readonly saving?: boolean;
  /** `null`: back to the default. Resolves true when saved. */
  readonly onSave: (value: string | null) => Promise<boolean>;
}

/** A path (or command). Saves on Enter or blur when it changed; Esc puts back the saved one. */
export function PathField(props: PathFieldProps): JSX.Element {
  const i18n = useI18n();
  // `undefined` while not editing: the field shows the saved value.
  const [draft, setDraft] = createSignal<string | undefined>(undefined);
  const shown = () => draft() ?? props.value ?? "";
  const commit = async () => {
    const typed = draft();
    if (typed === undefined) return;
    const next = typed.trim() === "" ? null : typed.trim();
    if (next === (props.value ?? null)) {
      setDraft(undefined);
      return;
    }
    if (await props.onSave(next)) setDraft(undefined);
  };
  return (
    <div class="set-path">
      <Input
        mono
        aria-labelledby={props.labelledBy}
        value={shown()}
        placeholder={props.fallback}
        disabled={props.disabled === true}
        error={props.error}
        spellcheck={false}
        autocomplete="off"
        onInput={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void commit();
          } else if (event.key === "Escape" && draft() !== undefined) {
            event.preventDefault();
            setDraft(undefined);
          }
        }}
      />
      <Show when={props.value !== null && props.value !== undefined}>
        <Button
          size="sm"
          variant="ghost"
          disabled={props.disabled === true || props.saving === true}
          onClick={() => {
            setDraft(undefined);
            void props.onSave(null);
          }}
        >
          {i18n.t("settings.useDefault")}
        </Button>
      </Show>
    </div>
  );
}

/** Several paths, one per line. Saves when it loses focus. */
export function PathListField(props: {
  readonly labelledBy: string;
  readonly value: ReadonlyArray<string> | null | undefined;
  readonly fallback: ReadonlyArray<string> | undefined;
  readonly error?: string | undefined;
  readonly disabled?: boolean;
  readonly saving?: boolean;
  readonly onSave: (value: ReadonlyArray<string> | null) => Promise<boolean>;
}): JSX.Element {
  const i18n = useI18n();
  const [draft, setDraft] = createSignal<string | undefined>(undefined);
  const shown = () => draft() ?? (props.value ?? []).join("\n");
  const commit = async () => {
    const typed = draft();
    if (typed === undefined) return;
    const lines = typed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const next = lines.length === 0 ? null : lines;
    if (JSON.stringify(next) === JSON.stringify(props.value ?? null)) {
      setDraft(undefined);
      return;
    }
    if (await props.onSave(next)) setDraft(undefined);
  };
  return (
    <div class="set-path">
      <Textarea
        mono
        rows={3}
        aria-labelledby={props.labelledBy}
        value={shown()}
        placeholder={(props.fallback ?? []).join("\n")}
        disabled={props.disabled === true}
        error={props.error}
        spellcheck={false}
        onInput={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => void commit()}
      />
      <Show when={props.value !== null && props.value !== undefined}>
        <Button
          size="sm"
          variant="ghost"
          disabled={props.disabled === true || props.saving === true}
          onClick={() => {
            setDraft(undefined);
            void props.onSave(null);
          }}
        >
          {i18n.t("settings.useDefault")}
        </Button>
      </Show>
    </div>
  );
}
