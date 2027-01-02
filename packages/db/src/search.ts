import { searchSnippet } from "@tsuzuri/core";
import type postgres from "postgres";

import { itemEmbeddingsExists } from "./embeddings.ts";
import { itemsTagged } from "./tags.ts";

/**
 * Hybrid search: full text and pgvector, fused with Reciprocal Rank Fusion.
 *
 * Neither half is a fallback for the other. Vector similarity buries exact
 * proper nouns -- a query for `Rust` lands among its conceptual neighbours --
 * while term matching misses paraphrase entirely. Fusing ranks rather than
 * scores is what lets two incomparable numbers decide one ordering.
 *
 * Three things in the SQL below are load-bearing:
 *
 *   The index answers with candidates, not with results: it knows that an
 *   article contains 東京 and 京都, not that it says 東京都. Counting the term
 *   in the article's key is what decides, and an article where it occurs zero
 *   times is dropped.
 *
 *   The count is raw term frequency, with no length normalisation. Left alone,
 *   a long article mentioning a term in passing outranks a short article about
 *   it, which is precisely the exact-product-name case this feature exists to
 *   get right. Dividing by sqrt(length) is the correction.
 *
 *   The vector arm returns its nearest N however far away they are. For a query
 *   few documents match textually, that fills the tail of every result set with
 *   unrelated articles, so candidates past a maximum distance are dropped.
 */

export type SearchFilters = {
  /** Only items published at or after this instant. */
  since?: Date | null;
  /** Only items delivered by one of these subscriptions. */
  sourceIds?: readonly string[] | null;
  /** Only items that carry this tag. */
  tagId?: string | null;
  /** Exclude items already read by the user. */
  unreadOnly?: boolean;
  userId: string;
};

export type SearchOptions = SearchFilters & {
  /** Raw terms from the query. Literal text: none of it is syntax. */
  terms: string[];
  /**
   * The query embedded by the active model, as a pgvector literal. Null
   * whenever the vector arm cannot run, which the caller decides: no model
   * configured, a model mismatch, or the provider failing on this query.
   */
  queryVector?: string | null;
  limit: number;
  /** Candidates each arm contributes before fusion. */
  candidateDepth?: number;
  /** Cosine distance beyond which a vector candidate is not a result. */
  maxDistance?: number;
};

export type SearchHit = {
  id: string;
  url: string;
  title: string | null;
  /** ISO 8601, formatted in SQL. See ISO_PUBLISHED_AT. */
  publishedAt: string;
  summary: string | null;
  /** Highlighted excerpt, absent for items only the vector arm found. */
  snippet: string | null;
  rrf: number;
  textRank: number | null;
  vectorRank: number | null;
};

export type SearchResult = {
  mode: "hybrid" | "text-only";
  hits: SearchHit[];
};

/** Reciprocal Rank Fusion constant. Mirrors RRF_K in @tsuzuri/core. */
const RRF_K = 60;

/**
 * Format a timestamp as ISO 8601 in SQL rather than relying on the driver.
 *
 * Once drizzle() wraps a postgres.js client it replaces the client's type
 * parsers, because it maps values itself. Raw queries on that same client then
 * receive timestamps as PostgreSQL's own text format -- `2026-08-08
 * 11:23:34.994689+00` -- while every endpoint built with Drizzle returns
 * `2026-08-08T11:23:34.994Z`. Two shapes for one field across two endpoints is
 * a trap for anything consuming the API, and an agent gets it wrong quietly.
 *
 * Formatting here makes the output the same whatever the driver is doing.
 */
const ISO_PUBLISHED_AT = `to_char(i.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Default cosine distance ceiling for the vector arm. */
export const DEFAULT_MAX_DISTANCE = 0.6;

function candidateDepthFor(options: SearchOptions): number {
  // Wider than the requested limit: an item ranked poorly by one arm and well
  // by the other has to be reachable for fusion to have anything to do.
  return options.candidateDepth ?? Math.max(options.limit * 10, 200);
}

type TextQuery = {
  /** Each term, in order, in the form that is counted in an article's key. */
  termKeys: string[];
  /** The same without those that have nothing to look for, each once. */
  keys: string[];
  /** The candidates for any of them, as a tsquery. */
  candidates: string;
};

/** What ends a word in a key. */
const MARK = "\x1f";

/**
 * What to look for, folded by the database the same way the articles are. The
 * last word of an unfinished term may go on, so `rus` also finds Rust.
 */
async function buildQuery(
  sql: postgres.Sql,
  terms: string[],
  unfinished: string[] = [],
): Promise<TextQuery | null> {
  const rows = await sql<{ termKeys: string[] | null; candidates: string | null }[]>`
    SELECT keys AS "termKeys", search_query(keys)::text AS candidates
    FROM (
      -- Without the mark that ends its last word, a term is also found in a
      -- longer one.
      SELECT array_agg(
        CASE WHEN term = ANY(${unfinished}::text[])
          THEN rtrim(search_key(term), ${MARK})
          ELSE search_key(term)
        END
        ORDER BY ordinal
      ) AS keys
      FROM unnest(${terms}::text[]) WITH ORDINALITY AS wanted (term, ordinal)
    ) folded
  `;
  const { termKeys, candidates } = rows[0] ?? {};
  if (!termKeys || !candidates) return null;
  const keys = [...new Set(termKeys)].filter((key) => key.replaceAll(MARK, "").trim() !== "");
  return { termKeys, keys, candidates };
}

/**
 * Items containing any of the terms, with how often they contain each and all.
 *
 * OFFSET 0 keeps the key from being computed once per term.
 */
function matchingItems(sql: postgres.Sql, query: TextQuery, where: postgres.Fragment) {
  return sql`
    SELECT i.id, i.published_at, length(i.search_text) AS text_length, counted.counts,
           counted.occurrences
    FROM items i
    CROSS JOIN LATERAL (SELECT search_key(i.search_text) AS key OFFSET 0) k
    CROSS JOIN LATERAL (
      SELECT array_agg(n ORDER BY t.ordinal) AS counts, sum(n)::int AS occurrences
      FROM unnest(${query.keys}::text[]) WITH ORDINALITY AS t (key, ordinal)
      CROSS JOIN LATERAL (
        SELECT (length(k.key) - length(replace(k.key, t.key, ''))) / length(t.key) AS n
      ) c
    ) counted
    WHERE search_vector(search_key(i.search_text)) @@ ${query.candidates}::tsquery
      AND ${where}
      AND counted.occurrences > 0
  `;
}

export async function hybridSearch(
  sql: postgres.Sql,
  options: SearchOptions,
): Promise<SearchResult> {
  const queryVector = options.queryVector ?? null;
  // Resolved before the empty-query shortcut, so an empty query reports the
  // same mode a real one would. Deciding it from queryVector alone made the
  // answer depend on the input: with no vector table, an empty query claimed
  // "hybrid" and a non-empty one admitted "text-only" on the same install.
  const useVector = queryVector !== null && (await itemEmbeddingsExists(sql));
  const mode = useVector ? "hybrid" : "text-only";
  if (options.terms.every((term) => term.trim() === "")) return { mode, hits: [] };
  // Once for both attempts below: it compares with every embedding.
  const nearest = useVector ? await nearestItems(sql, options, queryVector) : [];

  const query = await buildQuery(sql, options.terms);
  if (!query) return { mode, hits: [] };
  const { hits, matched } = await runSearch(sql, options, query, nearest);

  const unfinished = unfinishedTerms(options.terms, query, matched);
  if (unfinished.length === 0) return { mode, hits };
  const longer = await buildQuery(sql, options.terms, unfinished);
  if (!longer) return { mode, hits };
  return { mode, hits: (await runSearch(sql, options, longer, nearest, unfinished)).hits };
}

/**
 * Whole words first. Only when no article has a term is its last word allowed
 * to go on: `ai` should not bring up `aid` as long as there are articles about
 * AI, but an unfinished word should not come back empty.
 */
function unfinishedTerms(terms: string[], query: TextQuery, matched: Set<string>): string[] {
  return terms.filter((_, n) => {
    const key = query.termKeys[n] ?? "";
    return key.endsWith(MARK) && !matched.has(key);
  });
}

/** Of a TextQuery, the terms that any of the items in `matching` has. */
function matchedKeys(sql: postgres.Sql, query: TextQuery) {
  return sql`ARRAY(
    SELECT DISTINCT t.key
    FROM matching m, unnest(${query.keys}::text[], m.counts) AS t (key, n)
    WHERE t.n > 0
  )`;
}

/** The filters of a search, on an item `i`. */
function filters(sql: postgres.Sql, options: SearchFilters): postgres.Fragment {
  const since = options.since ? options.since.toISOString() : null;
  const anySource = !options.sourceIds;
  const sourceIds = [...(options.sourceIds ?? [])];
  const unreadOnly = options.unreadOnly ?? false;
  return sql`
    (${since}::timestamptz IS NULL OR i.published_at >= ${since}::timestamptz)
    AND (${anySource}::boolean OR EXISTS (
      SELECT 1 FROM item_sources s
      WHERE s.item_id = i.id AND s.source_id = ANY(${sourceIds}::uuid[])
    ))
    ${options.tagId ? sql`AND i.id IN ${itemsTagged(sql, options.userId, options.tagId)}` : sql``}
    AND (NOT ${unreadOnly}::boolean OR NOT EXISTS (
      SELECT 1 FROM item_state st
      WHERE st.item_id = i.id AND st.user_id = ${options.userId}::uuid
        AND st.read_at IS NOT NULL
    ))
  `;
}

/** The items closest to the query in meaning, closest first. */
async function nearestItems(
  sql: postgres.Sql,
  options: SearchOptions,
  queryVector: string,
): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT id
    FROM (
      SELECT e.item_id AS id, e.embedding <=> ${queryVector}::halfvec AS distance
      FROM item_embeddings e
      WHERE EXISTS (SELECT 1 FROM items i WHERE i.id = e.item_id AND ${filters(sql, options)})
      ORDER BY e.embedding <=> ${queryVector}::halfvec
      LIMIT ${candidateDepthFor(options)}
    ) v
    WHERE distance < ${options.maxDistance ?? DEFAULT_MAX_DISTANCE}
    ORDER BY distance
  `;
  return rows.map(({ id }) => id);
}

async function runSearch(
  sql: postgres.Sql,
  options: SearchOptions,
  query: TextQuery,
  nearest: string[],
  unfinished: string[] = [],
): Promise<{ hits: SearchHit[]; matched: Set<string> }> {
  const depth = candidateDepthFor(options);
  // Applied inside each arm. Filtering after fusion would leave fewer than
  // `depth` candidates, and none at all for a filter that few items pass.
  const where = filters(sql, options);

  const rows = await sql<
    (Omit<SearchHit, "snippet"> & { searchText: string; matched: string[] })[]
  >`
    WITH matching AS MATERIALIZED (${matchingItems(sql, query, where)}),
    text_arm AS (
      SELECT id, row_number() OVER (ORDER BY score DESC, published_at DESC) AS rank
      FROM (
        SELECT id, published_at,
               -- Length-normalised term frequency; see the note at the top.
               occurrences / sqrt(GREATEST(text_length, 1)) AS score
        FROM matching
        ORDER BY score DESC, published_at DESC
        LIMIT ${depth}
      ) t
    ),
    -- Empty without a query vector, so there is one query and one shape of
    -- answer: RRF over one arm is the order of that arm.
    vector_arm AS (
      SELECT id, rank FROM unnest(${nearest}::text[]) WITH ORDINALITY AS v (id, rank)
    ),
    fused AS (
      SELECT
        COALESCE(t.id, v.id) AS id,
        COALESCE(1.0 / (${RRF_K} + t.rank), 0) + COALESCE(1.0 / (${RRF_K} + v.rank), 0) AS rrf,
        t.rank AS text_rank,
        v.rank AS vector_rank
      FROM text_arm t
      FULL OUTER JOIN vector_arm v ON v.id = t.id
    )
    SELECT
      i.id,
      i.url,
      i.title,
      ${sql.unsafe(ISO_PUBLISHED_AT)} AS "publishedAt",
      i.summary,
      i.search_text AS "searchText",
      f.rrf::float8 AS rrf,
      f.text_rank::int AS "textRank",
      f.vector_rank::int AS "vectorRank",
      -- The terms that any article has. Not from the hits, which are limited.
      ${matchedKeys(sql, query)} AS matched
    FROM fused f
    JOIN items i ON i.id = f.id
    ORDER BY f.rrf DESC, i.published_at DESC
    LIMIT ${options.limit}
  `;

  return {
    hits: rows.map(({ searchText, matched: _, ...hit }) => ({
      ...hit,
      snippet: searchSnippet(searchText, options.terms, { unfinished }),
    })),
    matched: new Set(rows[0]?.matched),
  };
}

/**
 * Every item whose text holds all of the terms, for doing something to all of
 * them at once.
 *
 * Not the results of hybridSearch: those are the best of many, and what is near
 * in meaning has no end where it stops being about the query. This has one: the
 * words are there or they are not. What counts as a word is the same in both,
 * so that an unfinished one finds here what it finds there.
 */
export async function itemIdsWithTerms(
  sql: postgres.Sql,
  options: {
    terms: string[];
    userId: string;
    sourceIds: readonly string[] | null;
    tagId: string | null;
    /** Leave out what was stored at or after this instant. */
    until: string;
  },
): Promise<string[]> {
  const where = sql`
    i.created_at < ${options.until}::timestamptz AND ${filters(sql, options)}
  `;
  const find = async (query: TextQuery) => {
    const [row] = await sql<{ ids: string[]; matched: string[] }[]>`
      WITH matching AS MATERIALIZED (${matchingItems(sql, query, where)})
      SELECT
        ARRAY(SELECT id FROM matching WHERE 0 <> ALL (counts)) AS ids,
        ${matchedKeys(sql, query)} AS matched
    `;
    return { ids: row?.ids ?? [], matched: new Set(row?.matched) };
  };

  const query = await buildQuery(sql, options.terms);
  if (!query) return [];
  const { ids, matched } = await find(query);
  const unfinished = unfinishedTerms(options.terms, query, matched);
  if (unfinished.length === 0) return ids;
  const longer = await buildQuery(sql, options.terms, unfinished);
  return longer ? (await find(longer)).ids : ids;
}

/** How often each item contains the terms, for tests and for diagnosis. */
export async function textScores(
  sql: postgres.Sql,
  terms: string[],
  limit = 20,
): Promise<{ id: string; score: number }[]> {
  const query = await buildQuery(sql, terms);
  if (!query) return [];
  return sql<{ id: string; score: number }[]>`
    SELECT id, occurrences::float8 AS score
    FROM (${matchingItems(sql, query, sql`true`)}) m
    ORDER BY score DESC
    LIMIT ${limit}
  `;
}
