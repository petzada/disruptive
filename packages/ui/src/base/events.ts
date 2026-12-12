import type { JSX } from "@solidjs/web";

/** Calls a Solid event handler prop (a function or the bound `[handler, data]` form). */
export function callHandler<T, E extends Event>(
  handler: JSX.EventHandlerUnion<T, E> | undefined,
  event: E & { currentTarget: T; target: Element },
): void {
  if (handler === undefined) return;
  if (typeof handler === "function") {
    handler(event);
    return;
  }
  handler[0](handler[1], event);
}

type AnyHandler = JSX.EventHandlerUnion<unknown, Event>;

/**
 * Props for an element that receives handlers from two owners (a Kobalte trigger and the
 * component's own props): every `on*` handler of `injected` also calls the one in `own`, and
 * the refs are combined. `own` is read lazily, at event time.
 */
export function withInjected(injected: Record<string, unknown>, own: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...injected };
  for (const key of Object.keys(injected)) {
    if (!/^on[A-Z]/.test(key)) continue;
    const first = injected[key] as AnyHandler | undefined;
    out[key] = (event: Event & { currentTarget: unknown; target: Element }) => {
      callHandler(first, event);
      callHandler(own[key] as AnyHandler | undefined, event);
    };
  }
  if ("ref" in injected) out.ref = [injected.ref, own.ref];
  return out;
}
