import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import type { TagDecision } from "@tsuzuri/core";

import { tagKey } from "@tsuzuri/core";
import { createDatabase } from "./client.ts";
import { attachModelTags, suggestionsForReview } from "./enrichments.ts";
import { migrate } from "./migrate.ts";
import { DEFAULT_USER_ID } from "./schema.ts";
import { itemIdsWithTerms } from "./search.ts";
import {
  listTags,
  readTagDecisions,
  readTagRejections,
  readTags,
  replaceTagging,
  taggedItemIds,
  taggingIsEmpty,
  tagsOfItems,
  writeTagging,
} from "./tags.ts";
import { rejectWords, writeTags } from "./testing.ts";
import { type ListSelection, listedItemIds } from "./timeline.ts";

const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const AT = new Date("2026-11-01T00:00:00.000Z");
const LATER = "2100-01-01T00:00:00Z";

describeIfDb("tags", () => {
  let handle: ReturnType<typeof createDatabase>;
  const feeds: Record<string, string> = {};

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 4 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
    for (const feed of ["wire", "blog"]) {
      const [row] = await handle.sql<{ id: string }[]>`
        INSERT INTO sources (user_id, kind, url)
        VALUES (${DEFAULT_USER_ID}, 'feed', ${`https://${feed}.example/feed`})
        RETURNING id
      `;
      feeds[feed] = row?.id as string;
    }
  });
  beforeEach(async () => {
    await handle.sql`TRUNCATE items, item_state, clusters, item_tags, tags, tag_decisions, tag_rejections, tag_vocabulary CASCADE`;
  });
  afterAll(async () => {
    await handle?.close();
  });

  async function add(id: string, feed: string | null, text = id) {
    await handle.sql`
      INSERT INTO items (id, url, canonical_url, title, published_at, search_text)
      VALUES (${id}, ${`https://e.com/${id}`}, ${`https://e.com/${id}`}, ${id}, now(), ${text})
    `;
    if (feed === null) return;
    await handle.sql`
      INSERT INTO item_sources (item_id, source_id) VALUES (${id}, ${feeds[feed] as string})
    `;
  }
  const decide = (tagId: string, decisions: Record<string, TagDecision | null>) =>
    handle.sql.begin((tx) =>
      writeTagging(tx, {
        tags: [],
        decisions: Object.entries(decisions).map(([itemId, value]) => ({
          userId: DEFAULT_USER_ID,
          tagId,
          itemId,
          value,
          before: null,
          op: "test",
          at: AT,
        })),
        rejections: [],
      }),
    );
  const carriers = async (tagId: string) =>
    (await taggedItemIds(handle.sql, DEFAULT_USER_ID, tagId)).toSorted();

  test("what is written is read back, and replacing leaves nothing else", async () => {
    expect(await taggingIsEmpty(handle.sql)).toBe(true);
    const tag = { name: "Rust", byModel: true, createdAt: AT };
    const tagId = crypto.randomUUID();
    const state = {
      userId: DEFAULT_USER_ID,
      tagId,
      value: { tag, deleted: { mergedInto: crypto.randomUUID() } },
      before: { tag: { ...tag, name: "rust" }, deleted: null },
      op: "op",
      at: AT,
    };
    const decision = {
      userId: DEFAULT_USER_ID,
      tagId,
      itemId: "a",
      value: null,
      before: "off" as const,
      op: "op",
      at: AT,
    };
    await writeTags(handle.sql, [{ name: "other" }]);
    await rejectWords(handle.sql, "other");
    const rejection = { userId: DEFAULT_USER_ID, word: "no", op: "op", at: AT };
    await handle.sql.begin((tx) =>
      replaceTagging(tx, { tags: [state], decisions: [decision], rejections: [rejection] }),
    );
    expect(await readTags(handle.sql)).toEqual([state]);
    expect(await readTagDecisions(handle.sql)).toEqual([decision]);
    expect(await readTagDecisions(handle.sql, { op: "another" })).toEqual([]);
    expect(await readTagRejections(handle.sql)).toEqual([rejection]);
    expect(await taggingIsEmpty(handle.sql)).toBe(false);
  });

  test("words rejected before there was a table for them are compared like new ones", async () => {
    // As it was before 0014. Two of these are one word.
    await handle.sql.unsafe(`
      DROP TABLE tag_rejections;
      ALTER TABLE tag_vocabulary ADD COLUMN status text NOT NULL DEFAULT 'candidate';
      DROP FUNCTION tag_key;
      INSERT INTO tag_vocabulary (slug, label, status, observations) VALUES
        ('Ａｉ', 'Ａｉ', 'rejected', 5), ('ai', 'AI', 'rejected', 9),
        ('Ｗａｓｍ', 'Ｗａｓｍ', 'candidate', 7), ('wasm', 'wasm', 'candidate', 2), ('ｚｉｇ', 'ｚｉｇ', 'rejected', 8);
      DELETE FROM schema_migrations WHERE name = '0014_tag_rejections.sql';
    `);
    expect((await migrate(handle.sql)).applied).toEqual(["0014_tag_rejections.sql"]);
    const rejected = await readTagRejections(handle.sql, { recorded: false });
    expect(rejected.map(({ word }) => word).sort()).toEqual(["ai", "zig"]);
    const review = await suggestionsForReview(handle.sql, DEFAULT_USER_ID, 1);
    expect(review.map(({ slug, observations }) => [slug, observations])).toEqual([["wasm", 9]]);
    const words = ["Query  planners", "-Ａｉ-", "日本 語", "ÉCOLE", "--", "a--b"];
    const keys = await handle.sql<{ key: string }[]>`
      SELECT tag_key(word) AS key FROM unnest(${words}::text[]) WITH ORDINALITY AS t (word, n) ORDER BY n
    `;
    expect(keys.map(({ key }) => key)).toEqual(words.map((word) => tagKey(word) ?? word));
  });

  test("a person's word goes before what a model attached", async () => {
    for (const id of ["agreed", "refused", "undecided", "undone", "mine"]) await add(id, "wire");
    const { rust = "" } = await writeTags(handle.sql, [{ name: "rust", byModel: true }]);
    for (const id of ["agreed", "refused", "undecided", "undone"]) {
      await attachModelTags(handle.sql, id, ["rust"]);
    }
    await decide(rust, { agreed: "on", refused: "off", undone: null, mine: "on" });

    expect(await carriers(rust)).toEqual(["agreed", "mine", "undecided", "undone"]);
    const tags = await tagsOfItems(handle.sql, DEFAULT_USER_ID, [
      "agreed",
      "refused",
      "undecided",
      "undone",
      "mine",
    ]);
    expect(Object.fromEntries([...tags].map(([id, on]) => [id, on.map((tag) => tag.by)]))).toEqual({
      agreed: ["person"],
      undecided: ["model"],
      undone: ["model"],
      mine: ["person"],
    });
    expect((await listTags(handle.sql, DEFAULT_USER_ID)).map((tag) => tag.items)).toEqual([4]);
  });

  test("a deleted tag is on nothing that is shown", async () => {
    await add("a", "wire");
    const { gone = "" } = await writeTags(handle.sql, [
      { name: "gone", deleted: { mergedInto: null } },
    ]);
    await decide(gone, { a: "on" });
    expect(await tagsOfItems(handle.sql, DEFAULT_USER_ID, ["a"])).toEqual(new Map());
    expect(await listTags(handle.sql, DEFAULT_USER_ID)).toEqual([]);
  });

  test("tags are listed by name, and count what their lists show", async () => {
    for (const id of ["a", "b"]) await add(id, "wire");
    // Of a subscription that was removed: in no list.
    await add("loose", null);
    const ids = await writeTags(handle.sql, [{ name: "Zig" }, { name: "apparmor" }]);
    await decide(ids.Zig as string, { a: "on", b: "on", loose: "on", neverStored: "on" });
    await handle.sql`
      INSERT INTO item_state (user_id, item_id, read_at) VALUES (${DEFAULT_USER_ID}, 'a', now())
    `;
    expect(
      (await listTags(handle.sql, DEFAULT_USER_ID)).map(({ name, items, unread }) => ({
        name,
        items,
        unread,
      })),
    ).toEqual([
      { name: "apparmor", items: 0, unread: 0 },
      { name: "Zig", items: 2, unread: 1 },
    ]);
  });

  describe("everything in a list", () => {
    const listed = async (over: Partial<ListSelection> = {}) =>
      (
        await listedItemIds(handle.sql, {
          userId: DEFAULT_USER_ID,
          sourceIds: null,
          tagId: null,
          show: "all",
          until: LATER,
          collapse: false,
          ...over,
        })
      ).toSorted();

    beforeEach(async () => {
      for (const id of ["a", "b"]) await add(id, "wire");
      await add("c", "blog");
      await add("loose", null);
    });

    test("is what a subscription carries, narrowed by feed and tag", async () => {
      const { x = "" } = await writeTags(handle.sql, [{ name: "x" }]);
      await decide(x, { a: "on", c: "on", loose: "on" });
      expect(await listed()).toEqual(["a", "b", "c"]);
      expect(await listed({ sourceIds: [feeds.wire as string] })).toEqual(["a", "b"]);
      expect(await listed({ sourceIds: [] })).toEqual([]);
      expect(await listed({ tagId: x })).toEqual(["a", "c"]);
    });

    test("leaves out what arrived after it was shown", async () => {
      const until = "2026-06-01T00:00:00Z";
      await handle.sql`UPDATE items SET created_at = '2026-05-01' WHERE id = 'a'`;
      expect(await listed({ until })).toEqual(["a"]);
    });

    test("keeps, of the unread, what was read since it was shown", async () => {
      const [{ until } = { until: "" }] = await handle.sql<{ until: string }[]>`
        SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS until
      `;
      await handle.sql`UPDATE items SET created_at = '2026-05-01'`;
      await handle.sql`
        INSERT INTO item_state (user_id, item_id, read_at)
        VALUES (${DEFAULT_USER_ID}, 'a', '2026-05-02'), (${DEFAULT_USER_ID}, 'b', now())
      `;
      expect(await listed({ show: "unread", until })).toEqual(["b", "c"]);
    });

    test("shows a story as the one row the list shows", async () => {
      const [cluster] = await handle.sql<{ id: string }[]>`
        INSERT INTO clusters (representative_item_id, size, first_published_at, last_published_at)
        VALUES ('a', 2, now(), now()) RETURNING id
      `;
      await handle.sql`
        INSERT INTO item_clusters (item_id, cluster_id)
        VALUES ('a', ${cluster?.id as string}), ('c', ${cluster?.id as string})
      `;
      expect(await listed({ collapse: true })).toEqual(["a", "b"]);
      expect(await listed()).toEqual(["a", "b", "c"]);
    });
  });

  test("everything in a search is what holds every word", async () => {
    await add("both", "wire", "Rust and the borrow checker");
    await add("one", "wire", "Rust 1.90");
    await add("elsewhere", "blog", "the Rust borrow checker");
    await add("late", "wire", "Rust, borrow");
    await handle.sql`UPDATE items SET created_at = '2026-05-01' WHERE id <> 'late'`;
    const { x = "" } = await writeTags(handle.sql, [{ name: "x" }]);
    await decide(x, { elsewhere: "on" });
    const found = async (over: Partial<Parameters<typeof itemIdsWithTerms>[1]> = {}) =>
      (
        await itemIdsWithTerms(handle.sql, {
          terms: ["rust", "borrow"],
          userId: DEFAULT_USER_ID,
          sourceIds: null,
          tagId: null,
          until: "2026-06-01T00:00:00Z",
          ...over,
        })
      ).toSorted();

    expect(await found()).toEqual(["both", "elsewhere"]);
    expect(await found({ until: LATER })).toEqual(["both", "elsewhere", "late"]);
    expect(await found({ sourceIds: [feeds.wire as string] })).toEqual(["both"]);
    expect(await found({ tagId: x })).toEqual(["elsewhere"]);
    // A word like any other, and not what it means to the search index.
    expect(await found({ terms: ["checker", "OR", "1.90"] })).toEqual([]);
    // Nothing to look for is not everything.
    expect(await found({ terms: [] })).toEqual([]);
  });
});

describeIfDb("the migration to tags of their own", () => {
  test("keeps approved tags with their articles, and suggestions as they were", async () => {
    const handle = createDatabase({ url: DATABASE_URL as string, max: 2 });
    try {
      await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
      await handle.sql`
        CREATE TABLE schema_migrations (
          name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
        )
      `;
      const dir = `${import.meta.dir}/../migrations`;
      const before = (await readdir(dir)).filter((name) => name < "0013").toSorted();
      for (const name of before) {
        await handle.sql.unsafe(await readFile(`${dir}/${name}`, "utf8"));
        await handle.sql`INSERT INTO schema_migrations (name) VALUES (${name})`;
      }
      await handle.sql`
        INSERT INTO items (id, url, canonical_url, published_at, search_text)
        VALUES ('a', 'https://e.com/a', 'https://e.com/a', now(), 'a')
      `;
      await handle.sql`
        INSERT INTO tag_vocabulary (slug, label, status, approved_at)
        VALUES ('rust', 'rust', 'approved', now()), ('go', 'go', 'approved', now()),
               ('ｓｑｌ-の話', 'ＳＱＬ の話', 'approved', now()), ('ｃ＋＋', 'Ｃ＋＋', 'approved', now()),
               ('maybe', 'maybe', 'candidate', NULL), ('no', 'no', 'rejected', NULL)
      `;
      await handle.sql`
        INSERT INTO item_tags (item_id, tag_id, source)
        SELECT 'a', id, CASE slug WHEN 'rust' THEN 'model' ELSE 'manual' END
        FROM tag_vocabulary WHERE slug IN ('rust', 'go')
      `;

      await migrate(handle.sql);

      const on = (await tagsOfItems(handle.sql, DEFAULT_USER_ID, ["a"])).get("a");
      expect(on?.map(({ name, by }) => ({ name, by }))).toEqual([
        { name: "go", by: "person" },
        { name: "rust", by: "model" },
      ]);
      expect((await readTags(handle.sql)).every((state) => state.value.tag.byModel)).toBe(true);
      const keys = await handle.sql<{ name: string; key: string }[]>`SELECT name, key FROM tags`;
      expect(keys).toHaveLength(4);
      for (const { name, key } of keys) expect(key).toBe(tagKey(name) as string);
      const left = await handle.sql`SELECT slug FROM tag_vocabulary ORDER BY slug`;
      expect([...left] as unknown[]).toEqual([{ slug: "maybe" }, { slug: "no" }]);
      // No event says so yet, and the daemon has to tell.
      expect(await readTagRejections(handle.sql)).toEqual([]);
      expect(await readTagRejections(handle.sql, { recorded: false })).toMatchObject([
        { word: "no", op: "before-events" },
      ]);
    } finally {
      await handle.close();
    }
  });
});
