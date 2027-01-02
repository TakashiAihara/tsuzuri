import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { createDatabase, type Database } from "./client.ts";
import { migrate } from "./migrate.ts";
import {
  DEFAULT_USER_ID,
  itemSources,
  itemState,
  items,
  loadedObjects,
  sources,
} from "./schema.ts";

/**
 * Integration test against a real PostgreSQL with pgvector.
 *
 * Its main job is keeping the hand-written SQL migrations and the Drizzle
 * mirror in schema.ts honest: every table is exercised through Drizzle after
 * the SQL has run, so a column renamed in one place and not the other fails
 * here rather than in production.
 *
 * Skipped when TSUZURI_TEST_DATABASE_URL is unset so that `bun test` stays
 * usable without Docker.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;

const describeIfDb = DATABASE_URL ? describe : describe.skip;

describeIfDb("schema", () => {
  let handle: ReturnType<typeof createDatabase>;
  let db: Database;

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 2 });
    db = handle.db;
    // Start from nothing so the test describes the real first-run path.
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
  });

  afterAll(async () => {
    await handle?.close();
  });

  test("migrations are idempotent", async () => {
    const second = await migrate(handle.sql);
    expect(second.applied).toEqual([]);
    expect(second.skipped.length).toBeGreaterThan(0);
  });

  test("two processes that start at once migrate once", async () => {
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const results = await Promise.all([migrate(handle.sql), migrate(handle.sql)]);
    const applied = results.flatMap((result) => result.applied);
    expect(new Set(applied).size).toBe(applied.length);
    expect(results.map((result) => result.applied.length + result.skipped.length)).toEqual([
      applied.length,
      applied.length,
    ]);
  });

  test("required extensions are installed", async () => {
    const rows = await handle.sql<{ extname: string }[]>`
      SELECT extname FROM pg_extension WHERE extname <> 'plpgsql'
    `;
    expect(rows.map((r) => r.extname)).toContain("vector");
  });

  test("seeds the default user so single-user installs need no setup", async () => {
    const rows = await handle.sql<{ id: string }[]>`SELECT id FROM users`;
    expect(rows.map((r) => r.id)).toEqual([DEFAULT_USER_ID]);
  });

  test("the hourly spend bound has the indexes it scans", async () => {
    // The bound counts rows by when they were written, on both the answered
    // side and the failed side. An index the count does not use costs a write
    // per call; one it needs and does not have costs a scan.
    const rows = await handle.sql<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes
      WHERE tablename IN ('enrichments', 'enrichment_failures')
      ORDER BY indexname
    `;
    const names = rows.map((row) => row.indexname);
    expect(names).toContain("enrichments_by_created_at");
    expect(names).toContain("enrichment_failures_by_attempt");
    // The draft's (item_id, kind) index repeated a prefix of the primary key,
    // so every write through it was a write for nothing.
    expect(names).not.toContain("enrichments_by_item");
  });

  test("the tag observation count has the index it scans", async () => {
    // observations is counted out of the tags enrichments for one slug, and it
    // is asked once per slug the model suggests. Without the index the
    // vocabulary is a table scan per suggestion.
    const rows = await handle.sql<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE indexname = 'enrichments_by_tags'
    `;
    expect(rows[0]?.indexdef).toContain("model, prompt_version");
    expect(rows[0]?.indexdef).toContain("kind = 'tags'::text");
  });

  test("round-trips a source, an item and its state through Drizzle", async () => {
    const [source] = await db
      .insert(sources)
      .values({
        userId: DEFAULT_USER_ID,
        kind: "feed",
        url: "https://example.com/feed.xml",
        title: "Example",
      })
      .returning();
    expect(source?.status).toBe("active");
    expect(source?.fetchIntervalSeconds).toBe(3600);

    await db.insert(items).values({
      id: "a".repeat(64),
      url: "https://example.com/posts/hello",
      canonicalUrl: "https://example.com/posts/hello",
      title: "Hello",
      publishedAt: new Date("2026-08-09T00:00:00Z"),
      searchText: "Hello 機械学習の論文について",
    });

    await db.insert(itemSources).values({ itemId: "a".repeat(64), sourceId: source?.id as string });

    await db
      .insert(itemState)
      .values({ userId: DEFAULT_USER_ID, itemId: "a".repeat(64), readAt: new Date() });

    const state = await db
      .select()
      .from(itemState)
      .where(eq(itemState.itemId, "a".repeat(64)));
    expect(state).toHaveLength(1);
    expect(state[0]?.readAt).toBeInstanceOf(Date);
  });

  test("the same article can arrive from two sources without duplicating", async () => {
    // Two hundred subscriptions overlap in practice, and read state has to be
    // per article rather than per subscription.
    const [second] = await db
      .insert(sources)
      .values({ userId: DEFAULT_USER_ID, kind: "feed", url: "https://aggregator.example/feed.xml" })
      .returning();

    await db.insert(itemSources).values({ itemId: "a".repeat(64), sourceId: second?.id as string });

    const rows = await db
      .select()
      .from(itemSources)
      .where(eq(itemSources.itemId, "a".repeat(64)));
    expect(rows).toHaveLength(2);

    const itemRows = await db.select().from(items);
    expect(itemRows).toHaveLength(1);
  });

  // Drizzle query builders and postgres.js query objects are lazy thenables:
  // they only issue SQL once something awaits them. Handing one straight to
  // expect().rejects never runs the query and the test hangs, so force a real
  // promise first.
  const run = async (thenable: PromiseLike<unknown>): Promise<void> => {
    await thenable;
  };

  test("rejects a second subscription to the same URL", async () => {
    await expect(
      run(
        db
          .insert(sources)
          .values({ userId: DEFAULT_USER_ID, kind: "feed", url: "https://example.com/feed.xml" }),
      ),
    ).rejects.toThrow();
  });

  test("rejects an unknown source kind", async () => {
    await expect(
      run(handle.sql`
        INSERT INTO sources (user_id, kind, url)
        VALUES (${DEFAULT_USER_ID}, 'telepathy', 'https://example.com/x')
      `),
    ).rejects.toThrow();
  });

  test("deleting a source leaves the global item but drops the link", async () => {
    const [victim] = await db
      .select()
      .from(sources)
      .where(eq(sources.url, "https://aggregator.example/feed.xml"));

    await db.delete(sources).where(eq(sources.id, victim?.id as string));

    const links = await db
      .select()
      .from(itemSources)
      .where(eq(itemSources.itemId, "a".repeat(64)));
    expect(links).toHaveLength(1);

    const itemRows = await db.select().from(items);
    expect(itemRows).toHaveLength(1);
  });

  test("round-trips a loaded object through Drizzle with its defaults", async () => {
    const key = "items/dt=2026-11-08/20261108T000000Z-00000001.parquet";

    await db.insert(loadedObjects).values({ key, rows: 5 });

    const [stored] = await db.select().from(loadedObjects).where(eq(loadedObjects.key, key));
    expect(stored?.rows).toBe(5);
    expect(stored?.rejected).toBe(0);
    expect(stored?.loadedAt).toBeInstanceOf(Date);
  });

  test("loaded_objects refuses a repeated key and negative counts", async () => {
    const key = "items/dt=2026-11-08/20261108T000000Z-00000001.parquet";

    await expect(run(db.insert(loadedObjects).values({ key, rows: 1 }))).rejects.toThrow();
    await expect(
      run(db.insert(loadedObjects).values({ key: "k-neg", rows: -1 })),
    ).rejects.toThrow();
    await expect(
      run(db.insert(loadedObjects).values({ key: "k-rej", rows: 0, rejected: -1 })),
    ).rejects.toThrow();
  });
});
