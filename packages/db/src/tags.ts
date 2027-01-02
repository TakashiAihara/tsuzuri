import {
  isTagged,
  type TagDecision,
  type TagDecisionState,
  type Tagging,
  type TagRejection,
  type TagState,
  type TagValue,
  tagKey,
} from "@tsuzuri/core";
import type postgres from "postgres";

import { jsonb } from "./json.ts";

/**
 * The SQL of tags: which there are, what a person decided about them on
 * articles, and which articles carry one.
 *
 * `tags`, `tag_decisions` and `tag_rejections` are derived: what a person did is
 * recorded as events in storage, and these write what those events add up to. `item_tags`
 * is what a model attached. An article carries a tag when the person said so,
 * or when a model attached it and the person has said nothing.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** A tag's value as JSON holds it. */
type ValueRecord = {
  name: string;
  by_model: boolean;
  created_at: string;
  deleted: boolean;
  merged_into: string | null;
};

function toRecord({ tag, deleted }: TagValue): ValueRecord {
  return {
    name: tag.name,
    by_model: tag.byModel,
    created_at: tag.createdAt.toISOString(),
    deleted: deleted !== null,
    merged_into: deleted?.mergedInto ?? null,
  };
}

function toValue(record: ValueRecord): TagValue {
  return {
    tag: {
      name: record.name,
      byModel: record.by_model,
      createdAt: new Date(record.created_at),
    },
    deleted: record.deleted ? { mergedInto: record.merged_into } : null,
  };
}

/**
 * Keep a model from attaching a tag until this transaction is over, and wait
 * for one that is at it. See attachModelTags.
 */
export async function lockTags(tx: postgres.TransactionSql): Promise<void> {
  await tx`LOCK TABLE tags IN SHARE ROW EXCLUSIVE MODE`;
}

/** Whether a tag is there, and not deleted. */
export async function tagExists(sql: Sql, userId: string, tagId: string): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM tags WHERE id = ${tagId} AND user_id = ${userId} AND NOT deleted
  `;
  return rows.length > 0;
}

/** Every tag there is or was. There are few, so nothing reads less than all. */
export async function readTags(sql: Sql): Promise<TagState[]> {
  const rows = await sql<
    (ValueRecord & {
      id: string;
      userId: string;
      changedAt: string;
      op: string;
      before: ValueRecord | string | null;
    })[]
  >`
    SELECT id, user_id AS "userId", name, by_model, created_at, deleted, merged_into,
           changed_at AS "changedAt", op, before
    FROM tags
  `;
  return rows.map((row) => {
    // Text or parsed, depending on whether drizzle has wrapped the client.
    const before = typeof row.before === "string" ? JSON.parse(row.before) : row.before;
    return {
      userId: row.userId,
      tagId: row.id,
      value: toValue(row),
      before: before === null ? null : toValue(before),
      op: row.op,
      at: new Date(row.changedAt),
    };
  });
}

/**
 * What was decided: about these tags, on these items, by this operation, or
 * whichever of the three is given. With none, everything.
 */
export async function readTagDecisions(
  sql: Sql,
  about: { tagIds?: readonly string[]; itemIds?: readonly string[]; op?: string } = {},
): Promise<TagDecisionState[]> {
  const { tagIds, itemIds, op } = about;
  const rows = await sql<
    {
      userId: string;
      tagId: string;
      itemId: string;
      value: TagDecision | null;
      before: TagDecision | null;
      op: string;
      changedAt: string;
    }[]
  >`
    SELECT user_id AS "userId", tag_id AS "tagId", item_id AS "itemId", decision AS value,
           before, op, changed_at AS "changedAt"
    FROM tag_decisions
    WHERE true
      ${tagIds ? sql`AND tag_id = ANY(${[...tagIds]}::uuid[])` : sql``}
      ${itemIds ? sql`AND item_id = ANY(${[...itemIds]}::text[])` : sql``}
      ${op === undefined ? sql`` : sql`AND op = ${op}`}
  `;
  return rows.map(({ changedAt, ...row }) => ({ ...row, at: new Date(changedAt) }));
}

/**
 * The words that are not to be suggested again. Those rejected before that was
 * an event are in no event yet, and left out unless they are what is asked for.
 */
export async function readTagRejections(
  sql: Sql,
  { recorded = true }: { recorded?: boolean } = {},
): Promise<TagRejection[]> {
  const rows = await sql<{ userId: string; word: string; op: string; changedAt: string }[]>`
    SELECT user_id AS "userId", word, op, changed_at AS "changedAt"
    FROM tag_rejections
    WHERE recorded = ${recorded}
  `;
  return rows.map(({ changedAt, ...row }) => ({ ...row, at: new Date(changedAt) }));
}

/** Whether nobody has made a tag, used one or refused one, as far as PostgreSQL knows. */
export async function taggingIsEmpty(sql: Sql): Promise<boolean> {
  const [row] = await sql<{ empty: boolean }[]>`
    SELECT NOT EXISTS (SELECT 1 FROM tags)
       AND NOT EXISTS (SELECT 1 FROM tag_decisions)
       AND NOT EXISTS (SELECT 1 FROM tag_rejections WHERE recorded) AS empty
  `;
  return row?.empty ?? true;
}

/** PostgreSQL holds no more than 256 MB in one JSON array, and that is under a million rows. */
const ROWS_AT_ONCE = 50_000;

/** Write these over whatever is there about the same tags and items. */
export async function writeTagging(
  tx: postgres.TransactionSql,
  { tags, decisions, rejections }: Tagging,
): Promise<void> {
  if (tags.length > 0) {
    const records = tags.map(({ userId, tagId, value, before, op, at }) => ({
      ...toRecord(value),
      id: tagId,
      user_id: userId,
      key: tagKey(value.tag.name) ?? value.tag.name,
      changed_at: at,
      op,
      before: before && toRecord(before),
    }));
    await tx`
      INSERT INTO tags (id, user_id, name, key, by_model, created_at, deleted, merged_into,
                        changed_at, op, before)
      SELECT id, user_id, name, key, by_model, created_at, deleted, merged_into,
             changed_at, op, NULLIF(before, 'null'::jsonb)
      FROM jsonb_to_recordset(${jsonb(tx, records)}::jsonb)
        AS t(
          id uuid, user_id uuid, name text, key text, by_model boolean, created_at timestamptz,
          deleted boolean, merged_into uuid, changed_at timestamptz, op text, before jsonb
        )
      ON CONFLICT (id) DO UPDATE
      SET name = excluded.name,
          key = excluded.key,
          by_model = excluded.by_model,
          created_at = excluded.created_at,
          deleted = excluded.deleted,
          merged_into = excluded.merged_into,
          changed_at = excluded.changed_at,
          op = excluded.op,
          before = excluded.before
    `;
  }
  for (let start = 0; start < decisions.length; start += ROWS_AT_ONCE) {
    const some = decisions.slice(start, start + ROWS_AT_ONCE);
    const records = some.map(({ userId, tagId, itemId, value, before, op, at }) => ({
      user_id: userId,
      tag_id: tagId,
      item_id: itemId,
      decision: value,
      changed_at: at,
      op,
      before,
    }));
    await tx`
      INSERT INTO tag_decisions (user_id, tag_id, item_id, decision, changed_at, op, before)
      SELECT user_id, tag_id, item_id, decision, changed_at, op, before
      FROM jsonb_to_recordset(${jsonb(tx, records)}::jsonb)
        AS t(
          user_id uuid, tag_id uuid, item_id text, decision text, changed_at timestamptz,
          op text, before text
        )
      ON CONFLICT (user_id, tag_id, item_id) DO UPDATE
      SET decision = excluded.decision,
          changed_at = excluded.changed_at,
          op = excluded.op,
          before = excluded.before
    `;
  }
  if (rejections.length > 0) {
    const records = rejections.map(({ userId, word, op, at }) => ({
      user_id: userId,
      word,
      op,
      changed_at: at,
    }));
    await tx`
      INSERT INTO tag_rejections (user_id, word, op, changed_at)
      SELECT user_id, word, op, changed_at
      FROM jsonb_to_recordset(${jsonb(tx, records)}::jsonb)
        AS t(user_id uuid, word text, op text, changed_at timestamptz)
      ON CONFLICT (user_id, word) DO UPDATE
      SET op = excluded.op, changed_at = excluded.changed_at, recorded = true
    `;
  }
}

/** Make the tables hold exactly this, and what is still to be recorded. */
export async function replaceTagging(tx: postgres.TransactionSql, tagging: Tagging): Promise<void> {
  await tx`DELETE FROM tags`;
  await tx`DELETE FROM tag_decisions`;
  await tx`DELETE FROM tag_rejections WHERE recorded`;
  await writeTagging(tx, tagging);
}

/** The items that carry a tag, as a subquery of their ids. */
export function itemsTagged(sql: Sql, userId: string, tagId: string) {
  return sql`(
    SELECT d.item_id
    FROM tag_decisions d
    WHERE d.user_id = ${userId}::uuid AND d.tag_id = ${tagId}::uuid AND d.decision = 'on'
    UNION ALL
    SELECT m.item_id
    FROM item_tags m
    WHERE m.tag_id = ${tagId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM tag_decisions d
        WHERE d.user_id = ${userId}::uuid AND d.tag_id = m.tag_id AND d.item_id = m.item_id
          AND d.decision IS NOT NULL
      )
  )`;
}

export async function taggedItemIds(sql: Sql, userId: string, tagId: string): Promise<string[]> {
  const rows = await sql<{ item_id: string }[]>`
    SELECT item_id FROM ${itemsTagged(sql, userId, tagId)} t
  `;
  return rows.map((row) => row.item_id);
}

/** Which of these tags are on which of these items by a model's doing: "item tag". */
export async function modelTagged(
  sql: Sql,
  tagIds: readonly string[],
  itemIds: readonly string[],
): Promise<Set<string>> {
  const rows = await sql<{ itemId: string; tagId: string }[]>`
    SELECT item_id AS "itemId", tag_id AS "tagId"
    FROM item_tags
    WHERE tag_id = ANY(${[...tagIds]}::uuid[]) AND item_id = ANY(${[...itemIds]}::text[])
  `;
  return new Set(rows.map(({ itemId, tagId }) => `${itemId} ${tagId}`));
}

/** A tag that is there, as lists show it. */
export type ListedTag = {
  id: string;
  name: string;
  byModel: boolean;
  createdAt: string;
  /** Rows of its list: articles that a subscription carries. */
  items: number;
  unread: number;
};

/** Every tag that was not deleted, by name, with how much is under it. */
export async function listTags(sql: postgres.Sql, userId: string): Promise<ListedTag[]> {
  const rows = await sql<ListedTag[]>`
    WITH carried AS (
      SELECT d.tag_id, d.item_id
      FROM tag_decisions d
      WHERE d.user_id = ${userId} AND d.decision = 'on'
      UNION ALL
      SELECT m.tag_id, m.item_id
      FROM item_tags m
      WHERE NOT EXISTS (
        SELECT 1 FROM tag_decisions d
        WHERE d.user_id = ${userId} AND d.tag_id = m.tag_id AND d.item_id = m.item_id
          AND d.decision IS NOT NULL
      )
    ),
    counted AS (
      SELECT c.tag_id, count(*)::int AS items,
             (count(*) FILTER (WHERE st.read_at IS NULL))::int AS unread
      FROM carried c
      LEFT JOIN item_state st ON st.item_id = c.item_id AND st.user_id = ${userId}
      WHERE EXISTS (SELECT 1 FROM item_sources s WHERE s.item_id = c.item_id)
      GROUP BY c.tag_id
    )
    SELECT t.id, t.name, t.by_model AS "byModel", t.created_at AS "createdAt",
           COALESCE(n.items, 0) AS items, COALESCE(n.unread, 0) AS unread
    FROM tags t
    LEFT JOIN counted n ON n.tag_id = t.id
    WHERE t.user_id = ${userId} AND NOT t.deleted
  `;
  return rows
    .map((row) => ({ ...row, createdAt: new Date(row.createdAt).toISOString() }))
    .toSorted(byName);
}

/** A tag on an article. `by` is whose doing it is; the person's word when both. */
export type TagOnItem = { id: string; name: string; by: "person" | "model" };

/** The tags these items carry, by name. Items without any are left out. */
export async function tagsOfItems(
  sql: postgres.Sql,
  userId: string,
  itemIds: readonly string[],
): Promise<Map<string, TagOnItem[]>> {
  const found = new Map<string, TagOnItem[]>();
  if (itemIds.length === 0) return found;
  const ids = [...itemIds];
  const rows = await sql<
    {
      itemId: string;
      id: string;
      name: string;
      decision: TagDecision | null;
      attached: boolean;
    }[]
  >`
    SELECT x.item_id AS "itemId", t.id, t.name, d.decision, x.attached
    FROM (
      SELECT item_id, tag_id, bool_or(attached) AS attached
      FROM (
        SELECT item_id, tag_id, false AS attached FROM tag_decisions
        WHERE user_id = ${userId} AND item_id = ANY(${ids}::text[])
        UNION ALL
        SELECT item_id, tag_id, true FROM item_tags WHERE item_id = ANY(${ids}::text[])
      ) either
      GROUP BY item_id, tag_id
    ) x
    JOIN tags t ON t.id = x.tag_id AND t.user_id = ${userId} AND NOT t.deleted
    LEFT JOIN tag_decisions d
      ON d.user_id = ${userId} AND d.tag_id = x.tag_id AND d.item_id = x.item_id
  `;
  for (const { itemId, id, name, decision, attached } of rows) {
    if (!isTagged(decision, attached)) continue;
    const tag: TagOnItem = { id, name, by: decision === "on" ? "person" : "model" };
    const tags = found.get(itemId);
    if (tags) tags.push(tag);
    else found.set(itemId, [tag]);
  }
  for (const tags of found.values()) tags.sort(byName);
  return found;
}

/** The same order everywhere, whatever the database's locale. */
function byName(a: { id: string; name: string }, b: { id: string; name: string }): number {
  return NAMES.compare(a.name, b.name) || (a.id < b.id ? -1 : 1);
}
const NAMES = new Intl.Collator("ja", { numeric: true });
