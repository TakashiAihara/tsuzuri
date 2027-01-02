import type postgres from "postgres";

import { createInterestClusters, rebuildInterestClusters } from "./interest.ts";

/**
 * The item_embeddings table: runtime DDL and the queries over it.
 *
 * This is the one table that cannot go through the Drizzle mirror in schema.ts,
 * because its column type carries a dimension that is unknown until a model is
 * configured. Rather than fake a mirror that would be wrong for every real
 * installation, the table is created and queried here in raw SQL on the
 * postgres.js client that createDatabase() already returns.
 *
 * Everything that interpolates the dimension into DDL routes through
 * assertDimension() first: it reaches `sql.unsafe` as text, so treating it as a
 * plain number is the difference between a schema and an injection point.
 */

/**
 * Either a pool handle or a transaction handle.
 *
 * The helpers below are called both directly and from inside
 * rebuildItemEmbeddings' transaction, and postgres.js gives those two different
 * types.
 */
type SqlLike = postgres.Sql | postgres.TransactionSql;

const TABLE = "item_embeddings";

export type EmbeddingModelRow = {
  provider: string;
  model: string;
  dimensions: number;
};

export type EmbeddingCounts = {
  /** Items in the corpus, i.e. the size of a full backfill. */
  total: number;
  embedded: number;
  /** Items with neither a vector nor an exhausted retry schedule. */
  pending: number;
  failed: number;
};

export type PendingItem = {
  id: string;
  title: string | null;
  searchText: string;
};

/**
 * Bind an instant as text with an explicit cast.
 *
 * A Date interpolated straight into a postgres.js template reaches the driver
 * with no inferred type and fails to serialise ("Received an instance of Date").
 * The ingest path sidesteps this by going through Drizzle's typed operators;
 * this file talks to the driver directly, so it does the conversion itself.
 */
export function instant(at: Date): string {
  return at.toISOString();
}

/**
 * Widest embedding that fits in a row.
 *
 * They are stored in the row itself, two bytes to a dimension, and a row has to
 * fit in a page of 8 KB. Refused before the table is made, because the first
 * insert would be a late moment to find out.
 */
export const MAX_DIMENSIONS = 4_000;

function assertDimension(dimensions: number): number {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new Error(`refusing to build a vector column with dimension ${dimensions}`);
  }
  if (dimensions > MAX_DIMENSIONS) {
    throw new Error(
      `this model produces ${dimensions}-dimensional vectors, and at most ${MAX_DIMENSIONS} ` +
        "can be stored. Choose a model with fewer dimensions, or set EMBEDDING_DIMENSIONS if " +
        "the model supports shortening its output.",
    );
  }
  return dimensions;
}

/** The active model, or null when embeddings have never been enabled here. */
export async function readEmbeddingModel(sql: postgres.Sql): Promise<EmbeddingModelRow | null> {
  const rows = await sql<EmbeddingModelRow[]>`
    SELECT provider, model, dimensions FROM embedding_model WHERE id
  `;
  return rows[0] ?? null;
}

/** Record the active model, replacing whatever was there. */
export async function writeEmbeddingModel(
  sql: postgres.Sql,
  row: EmbeddingModelRow,
): Promise<void> {
  await sql`
    INSERT INTO embedding_model (id, provider, model, dimensions)
    VALUES (true, ${row.provider}, ${row.model}, ${assertDimension(row.dimensions)})
    ON CONFLICT (id) DO UPDATE
      SET provider = EXCLUDED.provider,
          model = EXCLUDED.model,
          dimensions = EXCLUDED.dimensions,
          created_at = now()
  `;
}

/**
 * Create the vector table at a given dimension, if it is not already there.
 *
 * No index: a search compares with every embedding. See
 * 0012_halfvec_embeddings.sql, which brings older tables to this form.
 */
export async function createEmbeddingTable(sql: SqlLike, dimensions: number): Promise<void> {
  const n = assertDimension(dimensions);
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      item_id    text PRIMARY KEY REFERENCES items (id) ON DELETE CASCADE,
      embedding  halfvec(${n}) STORAGE PLAIN NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

export async function ensureItemEmbeddings(sql: postgres.Sql, dimensions: number): Promise<void> {
  await sql.begin(async (tx) => {
    // IF NOT EXISTS alone fails when two processes start at the same moment.
    await tx`SELECT pg_advisory_xact_lock(hashtext('tsuzuri.item_embeddings'))`;
    await createEmbeddingTable(tx, dimensions);
    // The interest profile lives in the same vector space and is built at the
    // same dimension, so the two tables are created together. Keeping the pair
    // in one place is what stops a restart finding vectors with no profile table
    // to rank against.
    await createInterestClusters(tx, dimensions);
  });
}

/** Whether the vector table exists yet. */
export async function itemEmbeddingsExists(sql: SqlLike): Promise<boolean> {
  const rows = await sql<{ exists: boolean }[]>`
    SELECT to_regclass(${TABLE}) IS NOT NULL AS exists
  `;
  return rows[0]?.exists ?? false;
}

/** The dimension the table is actually built at, or null when it does not exist. */
export async function itemEmbeddingsDimension(sql: SqlLike): Promise<number | null> {
  const rows = await sql<{ dimension: number | null }[]>`
    SELECT atttypmod AS dimension
    FROM pg_attribute
    WHERE attrelid = to_regclass(${TABLE}) AND attname = 'embedding' AND NOT attisdropped
  `;
  const dimension = rows[0]?.dimension ?? null;
  return dimension === null || dimension < 0 ? null : dimension;
}

/**
 * Discard every vector and rebuild the table at a new dimension.
 *
 * Destructive by definition: vectors produced by one model are meaningless
 * against a query embedded by another, so a model switch cannot preserve them.
 *
 * All of it in one transaction. PostgreSQL is happy to roll DDL back, and the
 * intermediate states are ones nothing should ever observe: rows discarded
 * while the column still has the old dimension.
 *
 * Idempotent, so an interrupted rebuild is resumable: the table is already
 * empty and already at the target dimension, and running this again is a no-op
 * that leaves the backfill to continue.
 */
export async function rebuildItemEmbeddings(sql: postgres.Sql, dimensions: number): Promise<void> {
  const n = assertDimension(dimensions);

  await sql.begin(async (tx) => {
    if (await itemEmbeddingsExists(tx)) {
      // TRUNCATE before ALTER: altering the dimension of a populated column
      // fails ("expected N dimensions, not M"), and every row is being
      // discarded anyway.
      await tx.unsafe(`TRUNCATE ${TABLE}, unstored_embeddings`);
      // Changing the type puts the storage back to the type's default.
      await tx.unsafe(`
        ALTER TABLE ${TABLE}
          ALTER COLUMN embedding TYPE halfvec(${n}),
          ALTER COLUMN embedding SET STORAGE PLAIN
      `);
    } else {
      await createEmbeddingTable(tx, n);
    }

    // Past failures belong to the model being discarded. Carrying their retry
    // schedule forward would hold items back from a model that might embed
    // them without complaint.
    await tx`TRUNCATE embedding_failures`;

    // Every centroid is an average of vectors that are being discarded, so the
    // profile goes with them. Leaving it would rank the new model's vectors
    // against the old model's idea of what the reader likes.
    await rebuildInterestClusters(tx, n);
  });
}

/**
 * Items still waiting for a vector.
 *
 * There is no queue table: an item needs embedding exactly when it has no row
 * in item_embeddings, which means ingest enqueues new articles for free and a
 * rebuild re-enqueues everything by truncating. A queue would be a second
 * source of truth about the same fact, and the two would drift.
 *
 * Newest first, so a fresh install becomes useful for current articles
 * immediately instead of after the whole archive has been processed.
 */
export async function pendingEmbeddingItems(
  sql: postgres.Sql,
  limit: number,
  now = new Date(),
): Promise<PendingItem[]> {
  return sql<PendingItem[]>`
    SELECT i.id, i.title, i.search_text AS "searchText"
    FROM items i
    LEFT JOIN item_embeddings e ON e.item_id = i.id
    LEFT JOIN embedding_failures f ON f.item_id = i.id
    WHERE e.item_id IS NULL
      AND (f.next_attempt_at IS NULL OR f.next_attempt_at <= ${instant(now)}::timestamptz)
    ORDER BY i.published_at DESC
    LIMIT ${limit}
  `;
}

/**
 * Store a batch of vectors.
 *
 * One statement via UNNEST rather than a row per round trip. The vectors travel
 * as text and are cast, which is how pgvector takes a parameter. They are noted
 * as not in storage yet; see derived.ts.
 */
export async function insertEmbeddings(
  sql: postgres.Sql,
  rows: ReadonlyArray<{ itemId: string; vector: string }>,
): Promise<void> {
  if (rows.length === 0) return;
  const ids = rows.map((row) => row.itemId);
  const vectors = rows.map((row) => row.vector);
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO item_embeddings (item_id, embedding)
      SELECT id, vec::halfvec FROM UNNEST(${ids}::text[], ${vectors}::text[]) AS t(id, vec)
      ON CONFLICT (item_id) DO UPDATE
        SET embedding = EXCLUDED.embedding, created_at = now()
    `;
    await tx`
      INSERT INTO unstored_embeddings (item_id) SELECT unnest(${ids}::text[])
      ON CONFLICT (item_id) DO UPDATE SET created_at = now()
    `;
    await tx`DELETE FROM embedding_failures WHERE item_id = ANY(${ids}::text[])`;
  });
}

/**
 * Longest gap between retries of a failing item.
 *
 * A day, so that an item failing because the provider was misconfigured is
 * picked up again on its own once that is fixed, without anybody remembering
 * to ask for it.
 */
export const MAX_RETRY_BACKOFF_SECONDS = 24 * 60 * 60;

/** Seconds to wait before retrying an item that has failed this many times. */
export function retryBackoffSeconds(failures: number): number {
  return Math.min(60 * 2 ** Math.max(0, failures - 1), MAX_RETRY_BACKOFF_SECONDS);
}

export async function recordEmbeddingFailure(
  sql: postgres.Sql,
  itemId: string,
  error: string,
  now = new Date(),
): Promise<void> {
  const first = new Date(now.getTime() + retryBackoffSeconds(1) * 1000);
  await sql`
    INSERT INTO embedding_failures (item_id, failures, last_error, next_attempt_at)
    VALUES (${itemId}, 1, ${error.slice(0, 1000)}, ${instant(first)}::timestamptz)
    ON CONFLICT (item_id) DO UPDATE
      SET failures = embedding_failures.failures + 1,
          last_error = EXCLUDED.last_error,
          -- Doubling is computed in SQL from the row's current count, so
          -- concurrent workers cannot both read "1" and both schedule 120s.
          next_attempt_at = ${instant(now)}::timestamptz + make_interval(
            secs => LEAST(
              60 * pow(2, embedding_failures.failures),
              ${MAX_RETRY_BACKOFF_SECONDS}
            )::int
          )
  `;
}

export async function embeddingCounts(
  sql: postgres.Sql,
  now = new Date(),
): Promise<EmbeddingCounts> {
  // Before the first model is configured the vector table does not exist, and
  // every item is pending by definition. Branching in TypeScript rather than
  // splicing conditional fragments into one query: the splice was unreadable
  // and the two cases are genuinely different queries.
  if (!(await itemEmbeddingsExists(sql))) {
    const rows = await sql<{ total: number }[]>`SELECT count(*)::int AS total FROM items`;
    const total = rows[0]?.total ?? 0;
    return { total, embedded: 0, pending: total, failed: 0 };
  }

  const rows = await sql<{ total: number; embedded: number; pending: number; failed: number }[]>`
    SELECT
      (SELECT count(*)::int FROM items) AS total,
      (SELECT count(*)::int FROM item_embeddings) AS embedded,
      (SELECT count(*)::int FROM embedding_failures) AS failed,
      (
        SELECT count(*)::int
        FROM items i
        LEFT JOIN item_embeddings e ON e.item_id = i.id
        LEFT JOIN embedding_failures f ON f.item_id = i.id
        WHERE e.item_id IS NULL
          AND (f.next_attempt_at IS NULL OR f.next_attempt_at <= ${instant(now)}::timestamptz)
      ) AS pending
  `;
  return rows[0] ?? { total: 0, embedded: 0, pending: 0, failed: 0 };
}
