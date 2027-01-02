/**
 * The order in which changes reach the daemon: one after the other, so that
 * read and unread in quick succession arrive as they were made.
 */
let sending: Promise<unknown> = Promise.resolve();

/** What is being gathered, and how to hand it over. */
let gathering: { how: () => Promise<unknown>; timer: ReturnType<typeof setTimeout> } | null = null;
/** The last that was handed over, until the daemon has answered to it. */
let handedOver: Promise<unknown> = Promise.resolve();

/** Hand over what has been gathered so far, if anything. */
export function handOver(): void {
  const current = gathering;
  if (!current) return;
  gathering = null;
  clearTimeout(current.timer);
  handedOver = current.how().catch(() => undefined);
}

export function send<T>(work: () => Promise<T>): Promise<T> {
  // It was made before this.
  handOver();
  const result = sending.then(work);
  sending = result.catch(() => undefined);
  return result;
}

/**
 * Have many small changes sent at once: after a while, or as soon as something
 * else is sent. `how` sends them.
 */
export function gather(how: () => Promise<unknown>, ms: number): void {
  gathering ??= { how, timer: setTimeout(handOver, ms) };
}

/** When the daemon has answered to everything that was gathered up to now. */
export function gatheredSent(): Promise<unknown> {
  handOver();
  return handedOver;
}
