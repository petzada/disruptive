/**
 * An unbounded push queue read as an `AsyncIterable`: the user messages going into the SDK (streaming
 * input) and the normalized events coming out of an adapter. One reader. After `close`, the reader
 * gets what is left and then ends; `fail` ends it with an error instead.
 */
export class AsyncQueue<A> implements AsyncIterable<A> {
  readonly #items: Array<A> = [];
  #waiting: ((result: IteratorResult<A>) => void) | null = null;
  #waitingReject: ((error: unknown) => void) | null = null;
  #closed = false;
  #error: { readonly cause: unknown } | null = null;

  get closed(): boolean {
    return this.#closed;
  }

  push(item: A): void {
    if (this.#closed) return;
    const waiting = this.#waiting;
    if (waiting !== null) {
      this.#waiting = null;
      this.#waitingReject = null;
      waiting({ value: item, done: false });
      return;
    }
    this.#items.push(item);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const waiting = this.#waiting;
    if (waiting !== null && this.#items.length === 0) {
      this.#waiting = null;
      this.#waitingReject = null;
      waiting({ value: undefined, done: true });
    }
  }

  fail(cause: unknown): void {
    if (this.#closed) return;
    this.#error = { cause };
    this.#closed = true;
    const reject = this.#waitingReject;
    if (reject !== null && this.#items.length === 0) {
      this.#waiting = null;
      this.#waitingReject = null;
      reject(cause);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<A> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.#closed) {
          if (this.#error !== null) return Promise.reject(this.#error.cause);
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<A>>((resolve, reject) => {
          this.#waiting = resolve;
          this.#waitingReject = reject;
        });
      },
      return: () => {
        this.close();
        this.#items.length = 0;
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
