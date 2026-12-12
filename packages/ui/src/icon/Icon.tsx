import type { ComponentProps, JSX } from "@solidjs/web";
import { createMemo, omit } from "solid-js";
import { type IconName, type IconNode, icons } from "./icons.ts";

export interface IconProps extends Omit<ComponentProps<"svg">, "children" | "innerHTML"> {
  /** Tabler (outline) icon name. */
  readonly name: IconName;
  /** Accessible name. Without it the icon is decorative (`aria-hidden`). */
  readonly label?: string;
}

const escapeAttr = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

function markup(nodes: readonly IconNode[]): string {
  return nodes
    .map(([tag, attrs]) => {
      const pairs = Object.entries(attrs)
        .map(([key, value]) => `${key}="${escapeAttr(value)}"`)
        .join(" ");
      return `<${tag} ${pairs}/>`;
    })
    .join("");
}

/** Tabler outline icon as inline SVG. Size follows `font-size` (16px by default, class `.ti`). */
export function Icon(props: IconProps): JSX.Element {
  const rest = omit(props, "name", "label", "class");
  const inner = createMemo(() => markup(icons[props.name]));
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      role={props.label === undefined ? undefined : "img"}
      aria-label={props.label}
      aria-hidden={props.label === undefined ? "true" : undefined}
      {...rest}
      class={["ti", props.class]}
      innerHTML={inner()}
    />
  );
}
