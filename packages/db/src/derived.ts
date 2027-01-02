import type postgres from "postgres";

import type { EmbeddingModelRow } from "./embeddings.ts";
import type { EnrichmentKind } from "./enrichments.ts";
import { jsonb } from "./json.ts";

/**
 * The SQL between what the models made and its copy in storage.
 *
 * Making something and keeping it are apart: a model's answer is written to
 * PostgreSQL and shows at once, and is copied to storage later, many at a time.
 * The take functions hand out what storage does not have yet and mark it as
 * stored. They belong in one transaction with the writing, so that it is not
 * marked when that fails.
 *
 * The other way round, the load functions write rows from storage. The newer
 * row wins, so what was made here in the meantime stays, and loading something
 * again changes nothing. A row about an article that is not there is left out,
 * and they answer with how many those were. So is one that somebody threw away:
 * discarding is remembered, since older rows can turn up after it.
 */

const KINDS: EnrichmentKind[] = ["summary", "tags"];
/** As ISO 8601 and to the millisecond, which is what storage keeps. */
const ISO_CREATED_AT = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

export type DerivedEnrichment = {
  itemId: string;
  kind: string;
  model: string;
  promptVersion: string;
  content: unknown;
  createdAt: Date;
};
export type DerivedItemTag = { itemId: string; tagId: string; createdAt: Date };
export type DerivedEmbedding = { itemId: string; embedding: number[]; createdAt: Date };

/** `ageMs` is how long the oldest row has waited, 0 when there is none. */
export type Waiting = { rows: number; ageMs: number };

/** How much of each is not in storage yet, and for how long. */
export async function waitingForStorage(
  sql: postgres.Sql,
): Promise<{ enrichments: Waiting; itemTags: Waiting; embeddings: Waiting }> {
  const count = async (from: postgres.PendingQuery<postgres.Row[]>): Promise<Waiting> => {
    const [row] = await sql<Waiting[]>`
      SELECT count(*)::int AS rows,
             COALESCE(extract(epoch FROM now() - min(created_at)) * 1000, 0)::float8 AS "ageMs"
      FROM ${from}
    `;
    return row ?? { rows: 0, ageMs: 0 };
  };
  return {
    enrichments: await count(sql`enrichments WHERE NOT stored AND kind = ANY(${KINDS}::text[])`),
    itemTags: await count(sql`item_tags WHERE NOT stored`),
    embeddings: await count(sql`unstored_embeddings`),
  };
}

export async function takeEnrichments(
  tx: postgres.TransactionSql,
  limit: number,
): Promise<DerivedEnrichment[]> {
  const rows = await tx<(Omit<DerivedEnrichment, "createdAt"> & { createdAt: string })[]>`
    UPDATE enrichments SET stored = true
    WHERE (item_id, kind, lang, model, prompt_version) IN (
      SELECT item_id, kind, lang, model, prompt_version
      FROM enrichments
      WHERE NOT stored AND kind = ANY(${KINDS}::text[])
      ORDER BY created_at
      LIMIT ${limit}
    )
    RETURNING item_id AS "itemId", kind, model, prompt_version AS "promptVersion",
              content::text AS content, ${tx.unsafe(ISO_CREATED_AT)} AS "createdAt"
  `;
  return rows.map((row) => ({
    ...row,
    content: JSON.parse(row.content as string) as unknown,
    createdAt: new Date(row.createdAt),
  }));
}

/** All of them: with the answers that go to storage go the tags they led to. */
export async function takeItemTags(tx: postgres.TransactionSql): Promise<DerivedItemTag[]> {
  const rows = await tx<{ itemId: string; tagId: string; createdAt: string }[]>`
    UPDATE item_tags SET stored = true WHERE NOT stored
    RETURNING item_id AS "itemId", tag_id AS "tagId", ${tx.unsafe(ISO_CREATED_AT)} AS "createdAt"
  `;
  return rows.map((row) => ({ ...row, createdAt: new Date(row.createdAt) }));
}

/** With the model they are from, which this keeps from being replaced meanwhile. */
export async function takeEmbeddings(
  tx: postgres.TransactionSql,
  limit: number,
): Promise<{ space: EmbeddingModelRow; rows: DerivedEmbedding[] } | null> {
  const [space] = await tx<EmbeddingModelRow[]>`
    SELECT provider, model, dimensions FROM embedding_model WHERE id FOR SHARE
  `;
  if (!space) return null;
  const rows = await tx<{ itemId: string; embedding: string; createdAt: string }[]>`
    WITH taken AS (
      DELETE FROM unstored_embeddings
      WHERE item_id IN (SELECT item_id FROM unstored_embeddings ORDER BY created_at LIMIT ${limit})
      RETURNING item_id
    )
    SELECT item_id AS "itemId", embedding::text AS embedding,
           ${tx.unsafe(ISO_CREATED_AT)} AS "createdAt"
    FROM item_embeddings
    WHERE item_id IN (SELECT item_id FROM taken)
  `;
  return {
    space,
    rows: rows.map((row) => ({
      itemId: row.itemId,
      embedding: JSON.parse(row.embedding) as number[],
      createdAt: new Date(row.createdAt),
    })),
  };
}

/** What PostgreSQL's clock says, which is the one that dates what the models made. */
export async function databaseTime(sql: postgres.Sql): Promise<Date> {
  const rows = await sql<{ created_at: string }[]>`
    SELECT ${sql.unsafe(ISO_CREATED_AT)} AS created_at FROM (SELECT now() AS created_at) t
  `;
  return new Date((rows[0] as { created_at: string }).created_at);
}

/** Write down that an object is in the tables, whoever put it there. */
export async function markLoaded(
  tx: postgres.TransactionSql,
  key: string,
  rows: number,
): Promise<void> {
  await tx`
    INSERT INTO loaded_objects (key, rows) VALUES (${key}, ${rows})
    ON CONFLICT (key) DO NOTHING
  `;
}

/**
 * Keep anything from being discarded until this transaction is over, and wait
 * for who is at it. Otherwise a row that is being loaded would slip through.
 */
async function lockDiscards(tx: postgres.TransactionSql): Promise<void> {
  await tx`LOCK TABLE discarded_enrichments, discarded_embeddings IN SHARE ROW EXCLUSIVE MODE`;
}

/** Kinds this version does not write are passed over, and not counted as missing. */
export async function loadEnrichments(
  tx: postgres.TransactionSql,
  rows: readonly DerivedEnrichment[],
): Promise<{ missing: number }> {
  const known = rows.filter((row) => (KINDS as string[]).includes(row.kind));
  if (known.length === 0) return { missing: 0 };
  const records = known.map((row) => ({
    item_id: row.itemId,
    kind: row.kind,
    model: row.model,
    prompt_version: row.promptVersion,
    content: row.content,
    created_at: row.createdAt,
  }));
  await lockDiscards(tx);
  const [found] = await tx<{ count: number }[]>`
    WITH given AS (
      SELECT t.*
      FROM jsonb_to_recordset(${jsonb(tx, records)}::jsonb) AS t(
        item_id text, kind text, model text, prompt_version text, content jsonb,
        created_at timestamptz
      )
      JOIN items i ON i.id = t.item_id
    ),
    written AS (
      INSERT INTO enrichments (item_id, kind, model, prompt_version, content, created_at, stored)
      -- One statement cannot write a row twice.
      SELECT DISTINCT ON (item_id, kind, model, prompt_version)
             item_id, kind, model, prompt_version, content, created_at, true
      FROM given
      WHERE NOT EXISTS (
        SELECT 1 FROM discarded_enrichments d
        WHERE d.model = given.model AND d.prompt_version = given.prompt_version
          AND given.created_at <= d.at
      )
      ORDER BY item_id, kind, model, prompt_version, created_at DESC
      ON CONFLICT (item_id, kind, lang, model, prompt_version) DO UPDATE
      SET content = excluded.content, created_at = excluded.created_at, stored = true
      WHERE excluded.created_at > enrichments.created_at
    )
    SELECT count(*)::int AS count FROM given
  `;
  return { missing: known.length - (found?.count ?? 0) };
}

/** Take out what these models and prompts had answered by then. Answers how many that were. */
export async function discardEnrichmentsUntil(
  tx: postgres.TransactionSql,
  discarded: ReadonlyArray<{ model: string; promptVersion: string; at: Date }>,
): Promise<number> {
  if (discarded.length === 0) return 0;
  await lockDiscards(tx);
  const records = discarded.map(({ model, promptVersion, at }) => ({
    model,
    prompt_version: promptVersion,
    at,
  }));
  await tx`
    INSERT INTO discarded_enrichments (model, prompt_version, at)
    SELECT model, prompt_version, max(at)
    FROM jsonb_to_recordset(${jsonb(tx, records)}::jsonb)
      AS t(model text, prompt_version text, at timestamptz)
    GROUP BY model, prompt_version
    ON CONFLICT (model, prompt_version) DO UPDATE
    SET at = greatest(discarded_enrichments.at, excluded.at)
  `;
  const gone = await tx`
    DELETE FROM enrichments e
    USING discarded_enrichments d
    WHERE e.model = d.model AND e.prompt_version = d.prompt_version AND e.created_at <= d.at
  `;
  return gone.count;
}

export async function loadItemTags(
  tx: postgres.TransactionSql,
  rows: readonly DerivedItemTag[],
): Promise<{ missing: number }> {
  if (rows.length === 0) return { missing: 0 };
  const records = rows.map((row) => ({
    item_id: row.itemId,
    tag_id: row.tagId,
    created_at: row.createdAt,
  }));
  const [found] = await tx<{ count: number }[]>`
    WITH given AS (
      SELECT t.*
      FROM jsonb_to_recordset(${jsonb(tx, records)}::jsonb)
        AS t(item_id text, tag_id uuid, created_at timestamptz)
      JOIN items i ON i.id = t.item_id
    ),
    written AS (
      INSERT INTO item_tags (item_id, tag_id, created_at, stored)
      SELECT item_id, tag_id, created_at, true FROM given
      ON CONFLICT DO NOTHING
    )
    SELECT count(*)::int AS count FROM given
  `;
  return { missing: rows.length - (found?.count ?? 0) };
}

/** Embeddings of the model in use, from the place where storage has them. */
export async function loadEmbeddings(
  tx: postgres.TransactionSql,
  place: string,
  rows: readonly DerivedEmbedding[],
): Promise<{ missing: number }> {
  if (rows.length === 0) return { missing: 0 };
  await lockDiscards(tx);
  const ids = rows.map((row) => row.itemId);
  const vectors = rows.map((row) => `[${row.embedding.join(",")}]`);
  const times = rows.map((row) => row.createdAt.toISOString());
  const [found] = await tx<{ count: number }[]>`
    WITH given AS (
      -- The times as text: a client that drizzle has wrapped cannot send others.
      SELECT t.item_id, t.embedding::halfvec AS embedding, t.at::timestamptz AS created_at
      FROM unnest(${ids}::text[], ${vectors}::text[], ${times}::text[])
        AS t(item_id, embedding, at)
      JOIN items i ON i.id = t.item_id
    ),
    written AS (
      INSERT INTO item_embeddings (item_id, embedding, created_at)
      SELECT DISTINCT ON (item_id) item_id, embedding, created_at
      FROM given
      WHERE NOT EXISTS (
        SELECT 1 FROM discarded_embeddings d
        WHERE d.place = ${place} AND given.created_at <= d.at
      )
      ORDER BY item_id, created_at DESC
      ON CONFLICT (item_id) DO UPDATE
      SET embedding = excluded.embedding, created_at = excluded.created_at
      WHERE excluded.created_at > item_embeddings.created_at
    ),
    forgiven AS (
      DELETE FROM embedding_failures WHERE item_id IN (SELECT item_id FROM given)
    )
    SELECT count(*)::int AS count FROM given
  `;
  return { missing: rows.length - (found?.count ?? 0) };
}

/** Take out what there is from this place by then, which is the one of the model in use. */
export async function discardEmbeddingsUntil(
  tx: postgres.TransactionSql,
  place: string,
  at: Date,
): Promise<void> {
  const until = at.toISOString();
  await lockDiscards(tx);
  await tx`
    INSERT INTO discarded_embeddings (place, at) VALUES (${place}, ${until}::text::timestamptz)
    ON CONFLICT (place) DO UPDATE SET at = greatest(discarded_embeddings.at, excluded.at)
  `;
  await tx`DELETE FROM item_embeddings WHERE created_at <= ${until}::text::timestamptz`;
}

export async function hasSuggestions(sql: postgres.Sql): Promise<boolean> {
  return (await sql`SELECT 1 FROM tag_vocabulary LIMIT 1`).length > 0;
}

/**
 * Count anew how many articles each suggested word came up for, from the
 * answers there are. For a database that got them from storage: otherwise
 * suggestTag counts when a model names a word.
 *
 * A word is counted over one model and prompt, like there: those that named it
 * last.
 */
export async function recountSuggestions(sql: postgres.Sql): Promise<void> {
  await sql`
    WITH named AS (
      SELECT e.item_id, e.model, e.prompt_version, e.created_at,
             tag_key(name) AS word, list = 'candidates' AS suggested
      FROM enrichments e
      CROSS JOIN LATERAL (VALUES ('candidates'), ('tags')) AS lists (list)
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE jsonb_typeof(e.content->list) WHEN 'array' THEN e.content->list ELSE '[]' END
      ) AS name
      WHERE e.kind = 'tags'
    ),
    counted AS (
      SELECT word, count(DISTINCT item_id)::int AS observations,
             min(created_at) AS first, max(created_at) AS last
      FROM named
      GROUP BY word, model, prompt_version
      HAVING word IN (SELECT word FROM named WHERE suggested)
    ),
    -- Named by nothing but answers that were pruned.
    unnamed AS (
      DELETE FROM tag_vocabulary WHERE slug NOT IN (SELECT word FROM counted)
    )
    INSERT INTO tag_vocabulary (slug, label, observations, created_at)
    SELECT DISTINCT ON (word) word, word, observations, first
    FROM counted
    ORDER BY word, last DESC
    ON CONFLICT (slug) DO UPDATE SET observations = excluded.observations
  `;
}
