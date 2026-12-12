import type { JSX } from "@solidjs/web";
import { Match, Show, Switch } from "solid-js";
import { Icon, type IconName } from "../icon/index.ts";

export type AvatarSize = "sm" | "md" | "lg";
/** The 8 bot colors (one per bot, chosen at creation). */
export type BotColor = "coral" | "amber" | "lime" | "teal" | "sky" | "violet" | "magenta" | "slate";
/** free (green), working (pulses), wait (amber: waiting for you), off (gray), err (red). */
export type Presence = "free" | "working" | "wait" | "off" | "err";
/**
 * person: you, initials or photo. agent: Claude Code, Codex, Gemini (neutral tile with border).
 * quiet: subagent that finished. bot: a bot's colored tile (the robot character is a separate piece).
 */
export type AvatarKind = "person" | "agent" | "quiet" | "bot";

export interface AvatarProps {
  /** Accessible name, with the state when there is one ("Tess, trabalhando"): color is never the only signal. */
  readonly label: string;
  readonly kind?: AvatarKind | undefined;
  /** Bot color, for kind "bot". */
  readonly color?: BotColor | undefined;
  /** 20, 24 (default) or 32px. */
  readonly size?: AvatarSize | undefined;
  readonly initials?: string | undefined;
  readonly icon?: IconName | undefined;
  /** Photo URL (people only: bots never get a photo). */
  readonly src?: string | undefined;
  readonly presence?: Presence | undefined;
  readonly class?: JSX.ClassValue | undefined;
}

/**
 * Neutral tile for agents, subagents and people, or a bot's colored tile, with an optional presence
 * dot in the corner (design/guide-avatar.html). Presence pulses only when working, and stops with
 * "reduce motion". Set `--ground` on the container to the background color around the avatar.
 */
export function Avatar(props: AvatarProps): JSX.Element {
  return (
    <span
      role="img"
      aria-label={props.label}
      class={[
        "avatar",
        {
          sm: props.size === "sm",
          lg: props.size === "lg",
          agent: props.kind === "agent",
          quiet: props.kind === "quiet",
        },
        props.kind === "bot" && props.color !== undefined ? `c-${props.color}` : undefined,
        props.class,
      ]}
    >
      <Switch>
        <Match when={props.src}>{(src) => <img src={src()} alt="" />}</Match>
        <Match when={props.icon}>{(name) => <Icon name={name()} />}</Match>
        <Match when={props.initials}>{(initials) => <span aria-hidden="true">{initials()}</span>}</Match>
      </Switch>
      <Show when={props.presence}>{(presence) => <span class={["presence", presence()]} aria-hidden="true" />}</Show>
    </span>
  );
}
