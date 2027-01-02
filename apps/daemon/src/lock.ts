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
  /** Two passes would embed the same articles, and two first starts make the same table. */
  embeddings: 0x747a_0005,
  /** Two rebuilds write the same rows. */
  interest: 0x747a_0006,
  /** Two runs would each spend what is left of the hour. */
  enrichment: 0x747a_0007,
  /** What is discarded in storage has to come after what was written there before. */
  derived: 0x747a_0008,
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

/**
 * Do the work once no other process is at it.
 *
 * The signal ends the waiting, which then rejects. Work that has begun it
 * leaves alone.
 *
 * Several names are taken one after the other, on one connection. Anybody who
 * needs the same ones has to take them in the same order.
 */
export function whenFree<T>(
  sql: postgres.Sql,
  names: LockName | readonly LockName[],
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return hold(sql, async (tx) => {
    signal?.throwIfAborted();
    for (const name of [names].flat()) {
      const turn = tx`SELECT pg_advisory_xact_lock(${LOCKS[name]})`;
      const giveUp = () => turn.cancel();
      signal?.addEventListener("abort", giveUp, { once: true });
      try {
        await turn;
      } finally {
        signal?.removeEventListener("abort", giveUp);
      }
      signal?.throwIfAborted();
    }
    return work();
  });
}

async function hold<T>(
  sql: postgres.Sql,
  work: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  let lost = false;
  // postgres.js ends a transaction when its callback does, on whatever its
  // connection is by then: none, which ends this process, or a new one that is
  // in the middle of somebody else's transaction. So once the connection is
  // lost the callback must not end at all.
  const unlessLost = () => (lost ? new Promise<never>(() => {}) : undefined);
  try {
    const held = await sql.begin(async (tx) => {
      // It idles for as long as the work takes, which a server may not allow.
      await tx`SET LOCAL idle_in_transaction_session_timeout = 0`;
      try {
        // Wrapped, because begin() would await a result that is itself
        // promise-like or an array of them, and its type says so.
        return { result: await work(tx) };
      } finally {
        await unlessLost();
      }
    });
    return (held as { result: T }).result;
  } finally {
    lost = true;
  }
}
