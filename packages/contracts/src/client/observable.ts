/** A tiny observable value, so any UI framework (or none) can follow the connection. */
export interface Observable<A> {
  /** Current value. */
  readonly get: () => A;
  /** Calls `listener` on every change (not with the current value). Returns the unsubscribe. */
  readonly subscribe: (listener: (value: A) => void) => () => void;
}

export interface WritableObservable<A> extends Observable<A> {
  readonly set: (value: A) => void;
}

export function makeObservable<A>(initial: A): WritableObservable<A> {
  let value = initial;
  const listeners = new Set<(value: A) => void>();
  return {
    get: () => value,
    set: (next) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of [...listeners]) {
        try {
          listener(next);
        } catch {
          // A failing listener must not stop the others or the connection loop.
        }
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
