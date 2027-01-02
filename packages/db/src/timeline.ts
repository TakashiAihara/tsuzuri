import type postgres from "postgres";

import { LISTED_CLUSTER_SIZE, storyRowWithin } from "./interest.ts";
import { itemsTagged } from "./tags.ts";

/**
 * The reading list: which items it holds, how many of them are unread, and
 * which ones "mark all read" is about. Together, because the three have to
 * agree on what a row is. A count that is off by the stories a list collapses
 * never reaches zero, and nothing says why.
 *
 * `sourceIds` restricts to the items these subscriptions carry; null is every
 * subscription. A label is resolved to its subscriptions before it gets here.
 * `tagId` restricts to the items that carry a tag.
 */

export type ListedItem = {
  id: string;
  url: string;
  title: string | null;
  author: string | null;
  publishedAt: string;
  publishedAtEstimated: boolean;
  summary: string | null;
  readAt: string | null;
  starredAt: string | null;
  /** Items reporting the same story, including this one. 1 when it is alone. */
  clusterSize: number;
};

export type TimelineOptions = {
  userId: string;
  limit: number;
  sourceIds: readonly string[] | null;
  tagId?: string | null;
  unreadOnly: boolean;
  starredOnly: boolean;
  /** One row per story rather than one per report of it. */
  collapse: boolean;
  /** By publication date. */
  order: "newest" | "oldest";
  /**
   * Continue behind this item, in the same order. An item and not an offset:
   * reading takes rows out of an unread list, and an offset would then skip as
   * many as were read in between.
   */
  after?: string | null;
};

/** Items carried by one of these subscriptions, or by any at all. */
function carriedBy(sql: postgres.Sql, sourceIds: readonly string[] | null) {
  return sql`EXISTS (
    SELECT 1 FROM item_sources s
    WHERE s.item_id = i.id
      ${sourceIds === null ? sql`` : sql`AND s.source_id = ANY(${[...sourceIds]}::uuid[])`}
  )`;
}

/** Items that carry a tag, or any at all. */
function tagged(sql: postgres.Sql, userId: string, tagId: string | null | undefined) {
  return tagId ? sql`AND i.id IN ${itemsTagged(sql, userId, tagId)}` : sql``;
}

/** Published before or after an item, the id deciding between equal dates. */
function beyond(sql: postgres.Sql, itemId: string, side: "older" | "newer") {
  const at = sql`(SELECT p.published_at FROM items p WHERE p.id = ${itemId})`;
  // Not one row comparison: a list is newest first and then by ascending id.
  // The first half looks redundant, and is what lets the index on the date
  // start at the boundary.
  return side === "older"
    ? sql`(i.published_at <= ${at} AND (i.published_at < ${at} OR i.id > ${itemId}))`
    : sql`(i.published_at >= ${at} AND (i.published_at > ${at} OR i.id < ${itemId}))`;
}

export async function listTimeline(
  sql: postgres.Sql,
  options: TimelineOptions,
): Promise<ListedItem[]> {
  const { sourceIds } = options;
  const oldest = options.order === "oldest";
  return sql<ListedItem[]>`
    SELECT i.id,
           i.url,
           i.title,
           i.author,
           i.published_at AS "publishedAt",
           i.published_at_estimated AS "publishedAtEstimated",
           i.summary,
           st.read_at AS "readAt",
           st.starred_at AS "starredAt",
           ${sql.unsafe(LISTED_CLUSTER_SIZE)}::int AS "clusterSize"
    FROM items i
    LEFT JOIN item_state st ON st.item_id = i.id AND st.user_id = ${options.userId}
    LEFT JOIN item_clusters ic ON ic.item_id = i.id
    LEFT JOIN clusters cl ON cl.id = ic.cluster_id
    WHERE ${carriedBy(sql, sourceIds)}
      ${tagged(sql, options.userId, options.tagId)}
      ${options.unreadOnly ? sql`AND st.read_at IS NULL` : sql``}
      ${options.starredOnly ? sql`AND st.starred_at IS NOT NULL` : sql``}
      ${options.collapse ? sql`AND ${storyRowWithin(sql, sourceIds)}` : sql``}
      ${options.after ? sql`AND ${beyond(sql, options.after, oldest ? "newer" : "older")}` : sql``}
    ORDER BY ${oldest ? sql`i.published_at, i.id DESC` : sql`i.published_at DESC, i.id`}
    LIMIT ${options.limit}
  `;
}

/** The parts of a listing that are the same however its rows were chosen. */
export type ItemDetails = {
  id: string;
  sourceIds: string[];
  readAt: string | null;
  glanced: boolean;
  starredAt: string | null;
  /** The picture the subscription names for it. */
  imageUrl: string | null;
  /** The first <img> tags of the body, as they stand in it. */
  imageTags: string[];
};

export async function itemDetails(
  sql: postgres.Sql,
  options: { userId: string; ids: readonly string[] },
): Promise<Map<string, ItemDetails>> {
  if (options.ids.length === 0) return new Map();
  const rows = await sql<ItemDetails[]>`
    SELECT i.id,
           ARRAY(SELECT s.source_id::text FROM item_sources s WHERE s.item_id = i.id
                 ORDER BY s.first_seen_at, s.source_id) AS "sourceIds",
           st.read_at AS "readAt",
           COALESCE(st.glanced, false) AS glanced,
           st.starred_at AS "starredAt",
           i.image_url AS "imageUrl",
           -- Only the start of the body. A picture that stands for the article
           -- is there, and a listing should not have to read whole books.
           ARRAY(SELECT m[1] FROM regexp_matches(left(i.content_html, 50000), '<img\\s[^>]*>', 'gi') AS m
                 LIMIT 5) AS "imageTags"
    FROM items i
    LEFT JOIN item_state st ON st.item_id = i.id AND st.user_id = ${options.userId}
    WHERE i.id = ANY(${[...options.ids]}::text[])
  `;
  return new Map(rows.map((row) => [row.id, row]));
}

export type UnreadCounts = {
  /** Rows of the collapsed list of everything. */
  total: number;
  /** Rows of a label's collapsed list. Labels with nothing unread are left out. */
  labels: { label: string; unread: number }[];
  /** Items per subscription, whose list is never collapsed. */
  sources: { id: string; unread: number }[];
};

/** How many unread rows each list would show. */
export async function unreadCounts(sql: postgres.Sql, userId: string): Promise<UnreadCounts> {
  // Starts from what is unread, which stays small while the archive grows.
  // `stories` has only those with more than one report: any other item is its
  // own row. `shown` picks the row that stands for a story within a label, by
  // the rule of storyRowWithin, without looking at what is read.
  const rows = await sql<{ list: "all" | "label" | "source"; key: string; unread: number }[]>`
    WITH unread AS MATERIALIZED (
      SELECT s.item_id, s.source_id
      FROM item_sources s
      WHERE NOT EXISTS (
        SELECT 1 FROM item_state st
        WHERE st.item_id = s.item_id AND st.user_id = ${userId} AND st.read_at IS NOT NULL
      )
    ),
    stories AS MATERIALIZED (
      SELECT u.item_id, cl.id AS cluster_id, cl.representative_item_id
      FROM (SELECT DISTINCT item_id FROM unread) u
      JOIN item_clusters ic ON ic.item_id = u.item_id
      JOIN clusters cl ON cl.id = ic.cluster_id
      WHERE cl.size > 1
    ),
    filed AS MATERIALIZED (
      SELECT DISTINCT l.label, u.item_id
      FROM unread u
      JOIN sources src ON src.id = u.source_id
      CROSS JOIN LATERAL unnest(src.labels) AS l(label)
    ),
    shown AS (
      SELECT DISTINCT ON (t.label, t.cluster_id) t.label, m.item_id
      FROM (
        SELECT DISTINCT f.label, st.cluster_id, st.representative_item_id
        FROM filed f
        JOIN stories st ON st.item_id = f.item_id
      ) t
      JOIN item_clusters m ON m.cluster_id = t.cluster_id
      JOIN items mi ON mi.id = m.item_id
      WHERE EXISTS (
        SELECT 1 FROM item_sources ms
        JOIN sources msrc ON msrc.id = ms.source_id
        WHERE ms.item_id = m.item_id AND t.label = ANY(msrc.labels)
      )
      ORDER BY t.label, t.cluster_id,
               (m.item_id = t.representative_item_id) DESC, mi.published_at, mi.id
    )
    SELECT 'all' AS list, '' AS key, count(DISTINCT u.item_id)::int AS unread
    FROM unread u
    WHERE NOT EXISTS (
      SELECT 1 FROM stories st
      WHERE st.item_id = u.item_id AND st.representative_item_id <> u.item_id
    )
    UNION ALL
    SELECT 'label', f.label, count(*)::int
    FROM filed f
    WHERE NOT EXISTS (SELECT 1 FROM stories st WHERE st.item_id = f.item_id)
       OR EXISTS (SELECT 1 FROM shown w WHERE w.label = f.label AND w.item_id = f.item_id)
    GROUP BY f.label
    UNION ALL
    SELECT 'source', u.source_id::text, count(*)::int
    FROM unread u
    GROUP BY u.source_id
  `;
  const of = (list: string) => rows.filter((row) => row.list === list);
  return {
    total: of("all")[0]?.unread ?? 0,
    labels: of("label")
      .map(({ key, unread }) => ({ label: key, unread }))
      .sort((a, b) => (a.label < b.label ? -1 : 1)),
    sources: of("source").map(({ key, unread }) => ({ id: key, unread })),
  };
}

export type UnreadSelection = {
  userId: string;
  sourceIds: readonly string[] | null;
  tagId?: string | null;
  /** Leave out what was stored at or after this instant: the reader has not been shown it. */
  storedUntil: string;
  /** Whether the list shows a story as one row. */
  collapse: boolean;
  /** Only rows below this one in a newest-first list. */
  olderThan?: string | null;
  /** Only rows above it. */
  newerThan?: string | null;
};

/**
 * The unread items a list stands for, the other reports of its stories
 * included: a story is read as a whole.
 *
 * With a boundary, only the rows a list shows are measured against it. A
 * report hidden behind a row above the boundary may itself be older, and going
 * by it would mark that row read.
 */
export async function unreadItemIds(
  sql: postgres.Sql,
  selection: UnreadSelection,
): Promise<string[]> {
  const { userId, sourceIds, olderThan, newerThan } = selection;
  const rowsOnly = selection.collapse && Boolean(olderThan || newerThan);
  const rows = await sql<{ id: string }[]>`
    WITH picked AS (
      SELECT i.id, ic.cluster_id
      FROM items i
      LEFT JOIN item_clusters ic ON ic.item_id = i.id
      LEFT JOIN clusters cl ON cl.id = ic.cluster_id
      WHERE ${carriedBy(sql, sourceIds)}
        ${tagged(sql, userId, selection.tagId)}
        AND i.created_at < ${selection.storedUntil}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM item_state st
          WHERE st.item_id = i.id AND st.user_id = ${userId} AND st.read_at IS NOT NULL
        )
        ${rowsOnly ? sql`AND ${storyRowWithin(sql, sourceIds)}` : sql``}
        ${olderThan ? sql`AND ${beyond(sql, olderThan, "older")}` : sql``}
        ${newerThan ? sql`AND ${beyond(sql, newerThan, "newer")}` : sql``}
    )
    SELECT id FROM picked
    UNION
    SELECT m.item_id FROM item_clusters m WHERE m.cluster_id IN (SELECT cluster_id FROM picked)
  `;
  return rows.map((row) => row.id);
}

export type ListSelection = {
  userId: string;
  sourceIds: readonly string[] | null;
  tagId: string | null;
  show: "unread" | "all" | "starred";
  /** The `asOf` of the list: nothing that arrived since is in it. */
  until: string;
  collapse: boolean;
};

/**
 * The rows of a whole list, loaded or not, as it was when it was read: an
 * article read since then has not left it.
 */
export async function listedItemIds(
  sql: postgres.Sql,
  selection: ListSelection,
): Promise<string[]> {
  const { userId, sourceIds, tagId, show, until, collapse } = selection;
  const rows = await sql<{ id: string }[]>`
    SELECT i.id
    FROM items i
    LEFT JOIN item_state st ON st.item_id = i.id AND st.user_id = ${userId}
    LEFT JOIN item_clusters ic ON ic.item_id = i.id
    LEFT JOIN clusters cl ON cl.id = ic.cluster_id
    WHERE ${carriedBy(sql, sourceIds)}
      ${tagged(sql, userId, tagId)}
      AND i.created_at < ${until}::timestamptz
      ${show === "unread" ? sql`AND (st.read_at IS NULL OR st.read_at >= ${until}::timestamptz)` : sql``}
      ${show === "starred" ? sql`AND st.starred_at IS NOT NULL` : sql``}
      ${collapse ? sql`AND ${storyRowWithin(sql, sourceIds)}` : sql``}
  `;
  return rows.map((row) => row.id);
}

/** These items and every other report of their stories. */
export async function withStoryMembers(
  sql: postgres.Sql,
  ids: readonly string[],
): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM items WHERE id = ANY(${[...ids]}::text[])
    UNION
    SELECT m.item_id FROM item_clusters m
    WHERE m.cluster_id IN (
      SELECT cluster_id FROM item_clusters WHERE item_id = ANY(${[...ids]}::text[])
    )
  `;
  return rows.map((row) => row.id);
}

/**
 * A moment by which everything stored is visible, for `storedUntil`.
 *
 * Not simply now: a row is stamped with the start of the transaction that
 * writes it, and the loader writes a whole object in one. Rows of a load that
 * is still running are older than now and in no list yet. So when a
 * transaction of this program is open, the moment is its start.
 *
 * By the database's clock and to the microsecond, as rows are stamped. The
 * daemon's own clock may be another machine's.
 */
export async function visibleUntil(sql: postgres.Sql): Promise<string> {
  const [row] = await sql<{ at: string }[]>`
    SELECT to_char(
      least(clock_timestamp(), min(xact_start)) AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
    ) AS at
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND application_name = current_setting('application_name')
      AND pid <> pg_backend_pid()
  `;
  return (row as { at: string }).at;
}
