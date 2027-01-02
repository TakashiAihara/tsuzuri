import type { TagValue } from "@tsuzuri/core";
import type postgres from "postgres";

import { DEFAULT_USER_ID } from "./schema.ts";
import { writeTagging } from "./tags.ts";

/** Tags for a test, as the daemon would have written them. Returns their ids by name. */
export async function writeTags(
  sql: postgres.Sql,
  tags: {
    name: string;
    id?: string;
    byModel?: boolean;
    deleted?: TagValue["deleted"];
    at?: string;
  }[],
): Promise<Record<string, string>> {
  const states = tags.map(({ name, id, byModel = false, deleted = null, at }) => {
    const changedAt = new Date(at ?? "2026-11-01T00:00:00.000Z");
    return {
      userId: DEFAULT_USER_ID,
      tagId: id ?? crypto.randomUUID(),
      value: { tag: { name, byModel, createdAt: changedAt }, deleted },
      before: null,
      op: "test",
      at: changedAt,
    };
  });
  await sql.begin((tx) => writeTagging(tx, { tags: states, decisions: [], rejections: [] }));
  return Object.fromEntries(states.map((state) => [state.value.tag.name, state.tagId]));
}

/** Say that these words are not to be suggested again. */
export async function rejectWords(sql: postgres.Sql, ...words: string[]): Promise<void> {
  const rejections = words.map((word) => ({
    userId: DEFAULT_USER_ID,
    word,
    op: "test",
    at: new Date(),
  }));
  await sql.begin((tx) => writeTagging(tx, { tags: [], decisions: [], rejections }));
}
