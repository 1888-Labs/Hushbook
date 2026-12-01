// Steps that must run one after another. Hushbook has a few: transactions from
// one account (each takes the next account sequence), the watchtower's replay
// (each batch starts from the previous batch's honest state) and polling. They
// are written with these helpers instead of `await` inside loops, so the order
// is explicit and the code that can run in parallel stays parallel.
// No Node imports: the web viewer uses this file too.

/** Run `fn` on each item in order, each one after the previous has finished. */
export function inOrder<T>(items: readonly T[], fn: (item: T, index: number) => Promise<void>): Promise<void> {
  return items.reduce<Promise<void>>((prev, item, i) => prev.then(() => fn(item, i)), Promise.resolve());
}

/** Try `fn` on each item in order; the first result that is not undefined wins. */
export function firstResult<T, R>(items: readonly T[], fn: (item: T) => Promise<R | undefined>): Promise<R | undefined> {
  return items.reduce<Promise<R | undefined>>((prev, item) => prev.then((found) => (found === undefined ? fn(item) : found)), Promise.resolve(undefined));
}

/**
 * Run `step` until it returns undefined; otherwise wait the milliseconds it
 * returns and run it again. Timer based, so a poller that runs for days does
 * not build up a promise chain.
 */
export function repeat(step: () => Promise<number | undefined>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const tick = () => {
      step().then((wait) => (wait === undefined ? resolve() : setTimeout(tick, wait)), reject);
    };
    tick();
  });
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
