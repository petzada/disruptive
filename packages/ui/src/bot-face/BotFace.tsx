import type { JSX } from "@solidjs/web";
import { createMemo, Match, Show, Switch } from "solid-js";
import type { BotColor, Presence } from "../avatar/index.ts";

export const BOT_COLORS: readonly BotColor[] = ["coral", "amber", "lime", "teal", "sky", "violet", "magenta", "slate"];

export const BOT_ACCESSORIES = ["antenna", "ears", "bulb", "dish", "prop", "twin", "visor", "bolt"] as const;

export type BotAccessory = (typeof BOT_ACCESSORIES)[number];
export type BotFaceSize = "sm" | "md" | "lg" | "xl";

export interface BotFaceProps {
  readonly color: BotColor | string;
  readonly accessory: BotAccessory | string;
  /** Visual presence state: free, working, wait, off, err. Defaults to "free". */
  readonly state?: Presence | undefined;
  /** sm (20px), md (24px, default), lg (32px), xl (64px). */
  readonly size?: BotFaceSize | undefined;
  /** Accessible label (e.g. "Tess · QA, livre"). Omit or pass decorative when inside a labelled control. */
  readonly label?: string | undefined;
  readonly decorative?: boolean | undefined;
  readonly class?: JSX.ClassValue | undefined;
}

const HEAD_RADIUS: Readonly<Record<BotAccessory, number>> = {
  antenna: 10,
  ears: 11,
  bulb: 14,
  dish: 9,
  prop: 12,
  twin: 8,
  visor: 15,
  bolt: 6,
};

const COLOR_SET: ReadonlySet<string> = new Set(BOT_COLORS);
const ACCESSORY_SET: ReadonlySet<string> = new Set(BOT_ACCESSORIES);

export function normalizeBotColor(value: string): BotColor {
  return COLOR_SET.has(value) ? (value as BotColor) : "slate";
}

export function normalizeBotAccessory(value: string): BotAccessory {
  return ACCESSORY_SET.has(value) ? (value as BotAccessory) : "antenna";
}

const BODY = "var(--char-body)";
const LED = "var(--char-led)";
const SCREEN = "var(--char-screen)";

const X = 11;
const Y = 15;
const W = 42;
const H = 30;

/**
 * Robot character for bots (design/bots.js and design/guide-avatar.html).
 * Sizes: sm 20px, md 24px (head + presence dot); lg 32px, xl 64px (head + body + expressive face).
 */
export function BotFace(props: BotFaceProps): JSX.Element {
  const color = createMemo(() => normalizeBotColor(props.color));
  const accessory = createMemo(() => normalizeBotAccessory(props.accessory));
  const state = createMemo((): Presence => props.state ?? "free");
  const size = createMemo((): BotFaceSize => props.size ?? "md");
  const small = createMemo(() => size() === "sm" || size() === "md");
  const radius = createMemo(() => HEAD_RADIUS[accessory()]);
  const pad = createMemo(() => (small() ? 3.5 : 5));
  const sx = createMemo(() => X + pad());
  const sy = createMemo(() => Y + pad());
  const sw = createMemo(() => W - 2 * pad());
  const sh = createMemo(() => H - 2 * pad());
  const cx = createMemo(() => sx() + sw() / 2);
  const cy = createMemo(() => sy() + sh() / 2);
  const dx = createMemo(() => sw() * 0.2);

  const isHidden = () => props.decorative === true || props.label === undefined;

  return (
    <span
      role="img"
      aria-label={isHidden() ? undefined : props.label}
      aria-hidden={isHidden() ? "true" : undefined}
      data-kind={accessory()}
      data-state={state()}
      class={[
        "bot",
        `c-${color()}`,
        {
          sm: size() === "sm",
          lg: size() === "lg",
          xl: size() === "xl",
        },
        props.class,
      ]}
    >
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <g class="body">
          <Switch>
            <Match when={accessory() === "antenna"}>
              <path d="M32 14 V6" stroke={BODY} stroke-width="2.5" stroke-linecap="round" />
              <circle cx="32" cy="5" r="3" fill={BODY} />
            </Match>
            <Match when={accessory() === "ears"}>
              <rect x="6" y="24" width="6" height="12" rx="2.5" fill={BODY} />
              <rect x="52" y="24" width="6" height="12" rx="2.5" fill={BODY} />
            </Match>
            <Match when={accessory() === "bulb"}>
              <circle cx="32" cy="7" r="5" fill={LED} stroke={BODY} stroke-width="2" />
              <rect x="29" y="11" width="6" height="5" fill={BODY} />
            </Match>
            <Match when={accessory() === "dish"}>
              <path d="M32 15 V9" stroke={BODY} stroke-width="2.5" />
              <path d="M23 9 Q32 1 41 9 Z" fill={BODY} />
            </Match>
            <Match when={accessory() === "prop"}>
              <path d="M32 14 V8" stroke={BODY} stroke-width="2.5" />
              <path d="M21 7 Q32 3 43 7 Q32 9 21 7 Z" fill={BODY} />
            </Match>
            <Match when={accessory() === "twin"}>
              <path d="M22 14 V7 M42 14 V7" stroke={BODY} stroke-width="2.5" stroke-linecap="round" />
              <circle cx="22" cy="6" r="2.6" fill={BODY} />
              <circle cx="42" cy="6" r="2.6" fill={BODY} />
            </Match>
            <Match when={accessory() === "visor"}>
              <path d="M14 19 Q32 9 50 19" stroke={BODY} stroke-width="3" fill="none" stroke-linecap="round" />
            </Match>
            <Match when={accessory() === "bolt"}>
              <circle cx="16" cy="18" r="2" fill={SCREEN} opacity="0.5" />
              <circle cx="48" cy="18" r="2" fill={SCREEN} opacity="0.5" />
            </Match>
          </Switch>

          <Show when={!small()}>
            <rect x="24" y={Y + H - 2} width="16" height={60 - (Y + H)} rx="4" fill={BODY} />
          </Show>

          <rect x={X} y={Y} width={W} height={H} rx={radius()} fill={BODY} />
          <rect x={sx()} y={sy()} width={sw()} height={sh()} rx={Math.max(radius() - pad(), 3)} fill={SCREEN} />

          <Switch>
            <Match when={state() === "off"}>
              <g class="eyes" opacity="0.55">
                <rect x={cx() - dx() - 4} y={cy() - 0.8} width="8" height={small() ? 2.4 : 1.8} rx="1" fill={LED} />
                <rect x={cx() + dx() - 4} y={cy() - 0.8} width="8" height={small() ? 2.4 : 1.8} rx="1" fill={LED} />
              </g>
            </Match>
            <Match when={state() === "err"}>
              <g class="glitch">
                <path
                  d={`M${cx() - dx() - 3.5} ${cy() - 3.5} l7 7 m0 -7 l-7 7 M${cx() + dx() - 3.5} ${cy() - 3.5} l7 7 m0 -7 l-7 7`}
                  stroke="var(--color-danger)"
                  stroke-width="2.6"
                  stroke-linecap="round"
                />
              </g>
            </Match>
            <Match when={state() === "working"}>
              <g class="eyes">
                <rect x={cx() - dx() - 4} y={cy() - 3} width="8" height={small() ? 4 : 3.2} rx="1.6" fill={LED} />
                <rect x={cx() + dx() - 4} y={cy() - 3} width="8" height={small() ? 4 : 3.2} rx="1.6" fill={LED} />
              </g>
              <Show when={!small()}>
                <g class="scan">
                  <rect x={cx() - 3} y={cy() + 5} width="6" height="2" rx="1" fill={LED} />
                </g>
              </Show>
            </Match>
            <Match when={state() === "wait"}>
              <g class="eyes">
                <circle cx={cx() - dx()} cy={cy()} r={small() ? 4.4 : 4} fill={LED} />
                <circle cx={cx() + dx()} cy={cy()} r={small() ? 4.4 : 4} fill={LED} />
              </g>
            </Match>
            <Match when={true}>
              <g class="eyes">
                <rect x={cx() - dx() - 2.6} y={cy() - 5} width="5.2" height="10" rx="2.6" fill={LED} />
                <rect x={cx() + dx() - 2.6} y={cy() - 5} width="5.2" height="10" rx="2.6" fill={LED} />
              </g>
            </Match>
          </Switch>

          <Show when={state() === "wait" && !small()}>
            <path
              class="arm"
              d={`M42 ${Y + H + 4} C50 ${Y + H} 54 ${Y + H - 6} 55 ${Y + H - 12}`}
              stroke={BODY}
              stroke-width="4.5"
              fill="none"
              stroke-linecap="round"
            />
            <text
              x="52"
              y={Y + 2}
              font-size="13"
              font-weight="800"
              fill="var(--color-warn)"
              font-family="var(--font-sans)"
            >
              !
            </text>
          </Show>
        </g>

        <Show when={state() === "off" && !small()}>
          <text
            class="zz"
            x="50"
            y="12"
            font-size="11"
            font-weight="700"
            fill="var(--color-text-muted)"
            font-family="var(--font-sans)"
          >
            z
          </text>
        </Show>
      </svg>
      <Show when={small()}>
        <span class={["presence", state()]} aria-hidden="true" />
      </Show>
    </span>
  );
}
