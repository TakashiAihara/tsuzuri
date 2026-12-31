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
};

export type LockName = keyof typeof LOCKS;

/**
 * Do the work unless another process is at it, and say whether it was done.
 *
 * The locks belong to a connection of their own, so PostgreSQL lets go of them
 * when the process dies. They take a session: through a pooler that hands out
 * connections by the transaction, nothing would be locked.
 */
export async function ifFree<T>(
  sql: postgres.Sql,
  name: LockName,
  work: () => Promise<T>,
): Promise<{ done: true; result: T } | { done: false }> {
  return onConnection(sql, async (connection) => {
    const [row] = await connection<{ taken: boolean }[]>`
      SELECT pg_try_advisory_lock(${LOCKS[name]}) AS taken
    `;
    if (!row?.taken) return { done: false };
    try {
      return { done: true, result: await work() };
    } finally {
      await connection`SELECT pg_advisory_unlock(${LOCKS[name]})`;
    }
  });
}

/** Do the work once no other process is at it. */
export async function whenFree<T>(
  sql: postgres.Sql,
  name: LockName,
  work: () => Promise<T>,
): Promise<T> {
  return onConnection(sql, async (connection) => {
    await connection`SELECT pg_advisory_lock(${LOCKS[name]})`;
    try {
      return await work();
    } finally {
      await connection`SELECT pg_advisory_unlock(${LOCKS[name]})`;
    }
  });
}

async function onConnection<T>(
  sql: postgres.Sql,
  work: (connection: postgres.ReservedSql) => Promise<T>,
): Promise<T> {
  const connection = await sql.reserve();
  try {
    return await work(connection);
  } finally {
    connection.release();
  }
}
