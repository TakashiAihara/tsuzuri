import type postgres from "postgres";

/**
 * What only one process may do at a time, when a schedule runs rounds beside a
 * daemon that answers requests (LOOPS_ENABLED=false).
 *
 * Any numbers will do, as long as nothing else in the database uses them.
 */
const LOCKS = {
  /** Two collectors overwrite each other's fetch state and fetch everything twice. */
  collector: 0x747a_0001,
  /** Two rounds would send the same articles to the same models. */
  round: 0x747a_0002,
  /** A list read before a change must not be written to `sources` after it. */
  subscriptions: 0x747a_0003,
  /** Two loaders apply the same object, and the slower one stops at it. */
  loader: 0x747a_0004,
};

export type LockName = keyof typeof LOCKS;

/**
 * Do the work unless another process is at it, and say whether it was done.
 *
 * A lock is held by a transaction that does nothing else, on a connection of
 * its own. PostgreSQL lets go of it when the process dies, and it also holds
 * through a pooler. When the connection is lost, so is the lock: this then
 * rejects at once, while the work may still be going on.
 */
export function ifFree<T>(
  sql: postgres.Sql,
  name: LockName,
  work: () => Promise<T>,
): Promise<{ done: true; result: T } | { done: false }> {
  return hold(sql, async (tx) => {
    const [row] = await tx<{ taken: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(${LOCKS[name]}) AS taken
    `;
    return row?.taken ? { done: true, result: await work() } : { done: false };
  });
}

/** Do the work once no other process is at it. */
export function whenFree<T>(sql: postgres.Sql, name: LockName, work: () => Promise<T>): Promise<T> {
  return hold(sql, async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${LOCKS[name]})`;
    return work();
  });
}

async function hold<T>(
  sql: postgres.Sql,
  work: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  // Wrapped, because begin() would await a result that is itself a promise-like
  // or an array of them, and its type says so.
  const held = await sql.begin(async (tx) => {
    // It idles for as long as the work takes, which a server may not allow.
    await tx`SET LOCAL idle_in_transaction_session_timeout = 0`;
    return { result: await work(tx) };
  });
  return (held as { result: T }).result;
}
