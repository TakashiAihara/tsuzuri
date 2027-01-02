/**
 * Gives the connections to PostgreSQL a moment before the first request after a
 * quiet time.
 *
 * Cloud Run stops the process between requests. A database that goes to sleep
 * meanwhile closes its connections, and the process finds out only after the
 * request that woke it: the query goes out on a closed connection and fails.
 * Waiting lets it read first what came in while it stood still, and the query
 * then opens a new connection. Requests that come right behind wait as well.
 */
export function afterQuiet<Args extends unknown[], Result>(
  handle: (...args: Args) => Result | Promise<Result>,
  { quietMs = 60_000, settleMs = 50 }: { quietMs?: number; settleMs?: number } = {},
): (...args: Args) => Promise<Result> {
  let last = Date.now();
  let settled: Promise<void> = Promise.resolve();
  return async (...args) => {
    const now = Date.now();
    if (now - last > quietMs) settled = Bun.sleep(settleMs);
    last = now;
    await settled;
    return handle(...args);
  };
}
