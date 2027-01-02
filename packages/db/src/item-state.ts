import type { ItemState } from "@tsuzuri/core";
import type postgres from "postgres";

import { jsonb } from "./json.ts";

/**
 * item_state's SQL. The table is derived: what a person marked is recorded as
 * events in storage, and these write what those events add up to.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/** The state of these items, or of every item, for every user. */
export async function readItemStates(sql: Sql, itemIds?: string[]): Promise<ItemState[]> {
  const rows = await sql<
    {
      userId: string;
      itemId: string;
      readAt: string | null;
      glanced: boolean;
      starredAt: string | null;
      skippedAt: string | null;
      updatedAt: string;
    }[]
  >`
    SELECT user_id AS "userId", item_id AS "itemId", read_at AS "readAt",
           glanced, starred_at AS "starredAt", skipped_at AS "skippedAt", updated_at AS "updatedAt"
    FROM item_state
    ${itemIds ? sql`WHERE item_id = ANY(${itemIds}::text[])` : sql``}
  `;
  // Text or Date, depending on whether drizzle has wrapped the client.
  const instant = (value: string | null) => (value === null ? null : new Date(value));
  return rows.map((row) => ({
    userId: row.userId,
    itemId: row.itemId,
    readAt: instant(row.readAt),
    glanced: row.glanced,
    starredAt: instant(row.starredAt),
    skippedAt: instant(row.skippedAt),
    updatedAt: new Date(row.updatedAt),
  }));
}

/** Whether nobody has marked anything, as far as PostgreSQL knows. */
export async function itemStateIsEmpty(sql: Sql): Promise<boolean> {
  return (await sql`SELECT 1 FROM item_state LIMIT 1`).length === 0;
}

/** Write these states over whatever is there for the same items. */
export async function writeItemStates(
  tx: postgres.TransactionSql,
  states: ItemState[],
): Promise<void> {
  if (states.length === 0) return;
  await tx`
    INSERT INTO item_state (user_id, item_id, read_at, glanced, starred_at, skipped_at, updated_at)
    SELECT user_id, item_id, read_at, glanced, starred_at, skipped_at, updated_at
    FROM jsonb_to_recordset(${jsonb(tx, states.map(toRecord))}::jsonb)
      AS t(
        user_id uuid, item_id text, read_at timestamptz, glanced boolean,
        starred_at timestamptz, skipped_at timestamptz, updated_at timestamptz
      )
    ON CONFLICT (user_id, item_id) DO UPDATE
    SET read_at = excluded.read_at,
        glanced = excluded.glanced,
        starred_at = excluded.starred_at,
        skipped_at = excluded.skipped_at,
        updated_at = excluded.updated_at
  `;
}

/** Make item_state hold exactly these states. */
export async function replaceItemStates(
  tx: postgres.TransactionSql,
  states: ItemState[],
): Promise<void> {
  await tx`DELETE FROM item_state`;
  await writeItemStates(tx, states);
}

function toRecord(state: ItemState) {
  return {
    user_id: state.userId,
    item_id: state.itemId,
    read_at: state.readAt,
    glanced: state.glanced,
    starred_at: state.starredAt,
    skipped_at: state.skippedAt,
    updated_at: state.updatedAt,
  };
}
