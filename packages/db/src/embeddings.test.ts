import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { createDatabase } from "./client.ts";
import { waitingForStorage } from "./derived.ts";
import {
  embeddingCounts,
  ensureItemEmbeddings,
  insertEmbeddings,
  itemEmbeddingsDimension,
  itemEmbeddingsExists,
  MAX_DIMENSIONS,
  pendingEmbeddingItems,
  readEmbeddingModel,
  rebuildItemEmbeddings,
  recordEmbeddingFailure,
  retryBackoffSeconds,
  writeEmbeddingModel,
} from "./embeddings.ts";
import { migrate } from "./migrate.ts";

/**
 * item_embeddings is the one table with no Drizzle mirror, because its column
 * carries a dimension nothing static can state. That makes these tests the only
 * thing standing between the runtime DDL and the queries written against it, so
 * they exercise the real create, the real rebuild at a different dimension, and
 * the real pgvector operators.
 *
 * Skipped when TSUZURI_TEST_DATABASE_URL is unset, like the rest of the
 * database suite.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

describeIfDb("embeddings", () => {
  let handle: ReturnType<typeof createDatabase>;

  const item = (id: string, publishedAt: string, title: string) => ({
    id,
    publishedAt,
    title,
  });

  async function seedItems(rows: ReturnType<typeof item>[]) {
    for (const row of rows) {
      await handle.sql`
        INSERT INTO items (id, url, canonical_url, title, published_at, search_text)
        VALUES (
          ${row.id},
          ${`https://example.com/${row.id}`},
          ${`https://example.com/${row.id}`},
          ${row.title},
          ${row.publishedAt},
          ${row.title}
        )
        ON CONFLICT (id) DO NOTHING
      `;
    }
  }

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 2 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
  });

  afterAll(async () => {
    await handle?.close();
  });

  beforeEach(async () => {
    await handle.sql.unsafe("DROP TABLE IF EXISTS item_embeddings");
    await handle.sql`TRUNCATE embedding_failures, embedding_model`;
    await handle.sql`DELETE FROM items`;
  });

  test("the vector table does not exist until a model is configured", async () => {
    // The default install has no model, so there is nothing to create it from.
    expect(await itemEmbeddingsExists(handle.sql)).toBe(false);
    expect(await itemEmbeddingsDimension(handle.sql)).toBeNull();
  });

  test("counts report everything pending before the table exists", async () => {
    await seedItems([item("a", "2026-08-01", "one"), item("b", "2026-08-02", "two")]);
    expect(await embeddingCounts(handle.sql)).toEqual({
      total: 2,
      embedded: 0,
      pending: 2,
      failed: 0,
    });
  });

  test("creates the table at the probed dimension", async () => {
    await ensureItemEmbeddings(handle.sql, 4);
    expect(await itemEmbeddingsExists(handle.sql)).toBe(true);
    expect(await itemEmbeddingsDimension(handle.sql)).toBe(4);
  });

  test("creating twice is a no-op, so a restart is safe", async () => {
    await ensureItemEmbeddings(handle.sql, 4);
    await ensureItemEmbeddings(handle.sql, 4);
    expect(await itemEmbeddingsDimension(handle.sql)).toBe(4);
  });

  test("several processes may create it at once", async () => {
    for (let i = 0; i < 5; i++) {
      await handle.sql`DROP TABLE IF EXISTS item_embeddings, interest_clusters`;
      await Promise.all(Array.from({ length: 4 }, () => ensureItemEmbeddings(handle.sql, 4)));
    }
    expect(await itemEmbeddingsDimension(handle.sql)).toBe(4);
  });

  test("refuses an implausible dimension rather than building a column from it", async () => {
    // The dimension reaches DDL as text, so it is the one value that must not
    // be trusted from a caller.
    await expect(ensureItemEmbeddings(handle.sql, 0)).rejects.toThrow(/refusing/);
    await expect(ensureItemEmbeddings(handle.sql, 1.5)).rejects.toThrow(/refusing/);
    await expect(ensureItemEmbeddings(handle.sql, -1)).rejects.toThrow(/refusing/);
  });

  test("refuses a model too wide to store, before creating anything", async () => {
    await expect(ensureItemEmbeddings(handle.sql, 4001)).rejects.toThrow(/at most 4000/);
    await expect(ensureItemEmbeddings(handle.sql, 4001)).rejects.toThrow(/EMBEDDING_DIMENSIONS/);
    expect(await itemEmbeddingsExists(handle.sql)).toBe(false);
  });

  test("stores the widest embedding it accepts, under an id as long as they are", async () => {
    const id = "a".repeat(64);
    await seedItems([item(id, "2026-08-01", "one")]);
    await ensureItemEmbeddings(handle.sql, MAX_DIMENSIONS);
    const vector = `[${Array.from({ length: MAX_DIMENSIONS }, () => 0.01).join(",")}]`;
    await insertEmbeddings(handle.sql, [{ itemId: id, vector }]);
    expect(await embeddingCounts(handle.sql)).toMatchObject({ embedded: 1 });
  });

  test("an older table is converted, with its embeddings", async () => {
    const wide = (first: number) =>
      `[${Array.from({ length: 1024 }, (_, i) => (i === 0 ? first : 0.001 * (i % 7))).join(",")}]`;
    await seedItems([item("a", "2026-08-01", "one"), item("b", "2026-08-02", "two")]);
    await handle.sql.unsafe(`
      CREATE TABLE item_embeddings (
        item_id    text PRIMARY KEY REFERENCES items (id) ON DELETE CASCADE,
        embedding  vector(1024) NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX item_embeddings_hnsw ON item_embeddings USING hnsw (embedding vector_cosine_ops);
      INSERT INTO item_embeddings (item_id, embedding) VALUES ('a', '${wide(1)}'), ('b', '${wide(-1)}');
      DELETE FROM schema_migrations WHERE name = '0012_halfvec_embeddings.sql';
    `);

    expect((await migrate(handle.sql)).applied).toEqual(["0012_halfvec_embeddings.sql"]);

    expect(await itemEmbeddingsDimension(handle.sql)).toBe(1024);
    const [row] = await handle.sql`
      SELECT (SELECT item_id FROM item_embeddings ORDER BY embedding <=> ${wide(1)}::halfvec LIMIT 1) AS nearest,
             (SELECT count(*)::int FROM item_embeddings) AS count,
             (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
              WHERE attrelid = 'item_embeddings'::regclass AND attname = 'embedding') AS type,
             to_regclass('item_embeddings_hnsw')::text AS index,
             -- In the row, not beside it.
             pg_relation_size((SELECT reltoastrelid FROM pg_class WHERE relname = 'item_embeddings'))::int AS beside
    `;
    expect(row).toEqual({ nearest: "a", count: 2, type: "halfvec(1024)", index: null, beside: 0 });
  });

  test("embeddings from before storage kept them are waiting for it", async () => {
    await seedItems([item("a", "2026-08-01", "one")]);
    await ensureItemEmbeddings(handle.sql, 4);
    await insertEmbeddings(handle.sql, [{ itemId: "a", vector: "[1,0,0,0]" }]);
    await handle.sql`UPDATE item_embeddings SET created_at = now() - interval '2 days'`;
    // As it was before 0015.
    await handle.sql.unsafe(`
      DROP TABLE unstored_embeddings, discarded_enrichments, discarded_embeddings;
      ALTER TABLE enrichments DROP COLUMN stored;
      ALTER TABLE item_tags DROP COLUMN stored;
      DELETE FROM schema_migrations WHERE name = '0015_derived_in_storage.sql';
    `);
    await migrate(handle.sql);
    const { embeddings } = await waitingForStorage(handle.sql);
    expect(embeddings.rows).toBe(1);
    expect(embeddings.ageMs).toBeGreaterThan(24 * 60 * 60 * 1000);
  });

  test("stores vectors and finds the nearest by cosine distance", async () => {
    await seedItems([
      item("a", "2026-08-01", "one"),
      item("b", "2026-08-02", "two"),
      item("c", "2026-08-03", "three"),
    ]);
    await ensureItemEmbeddings(handle.sql, 4);
    await insertEmbeddings(handle.sql, [
      { itemId: "a", vector: "[1,0,0,0]" },
      { itemId: "b", vector: "[0.9,0.1,0,0]" },
      { itemId: "c", vector: "[0,0,1,0]" },
    ]);

    const rows = await handle.sql<{ item_id: string }[]>`
      SELECT item_id FROM item_embeddings ORDER BY embedding <=> '[1,0,0,0]'::vector LIMIT 2
    `;
    expect(rows.map((r) => r.item_id)).toEqual(["a", "b"]);
  });

  test("re-inserting an item replaces its vector rather than failing", async () => {
    await seedItems([item("a", "2026-08-01", "one")]);
    await ensureItemEmbeddings(handle.sql, 4);
    await insertEmbeddings(handle.sql, [{ itemId: "a", vector: "[1,0,0,0]" }]);
    await insertEmbeddings(handle.sql, [{ itemId: "a", vector: "[0,1,0,0]" }]);

    const rows = await handle.sql<{ embedding: string }[]>`
      SELECT embedding::text FROM item_embeddings WHERE item_id = 'a'
    `;
    expect(rows[0]?.embedding).toBe("[0,1,0,0]");
  });

  test("an empty insert makes no statement", async () => {
    await ensureItemEmbeddings(handle.sql, 4);
    await insertEmbeddings(handle.sql, []);
    expect(await embeddingCounts(handle.sql)).toMatchObject({ embedded: 0 });
  });

  describe("pending selection", () => {
    beforeEach(async () => {
      await seedItems([
        item("old", "2026-08-01", "oldest"),
        item("mid", "2026-08-02", "middle"),
        item("new", "2026-08-03", "newest"),
      ]);
      await ensureItemEmbeddings(handle.sql, 4);
    });

    test("returns items with no vector, newest first", async () => {
      // Newest first so a fresh install is useful for current articles before
      // the whole archive has been processed.
      const pending = await pendingEmbeddingItems(handle.sql, 10);
      expect(pending.map((row) => row.id)).toEqual(["new", "mid", "old"]);
    });

    test("carries the text the item will be embedded from", async () => {
      const pending = await pendingEmbeddingItems(handle.sql, 1);
      expect(pending[0]).toMatchObject({ id: "new", title: "newest", searchText: "newest" });
    });

    test("skips items that already have a vector", async () => {
      await insertEmbeddings(handle.sql, [{ itemId: "new", vector: "[1,0,0,0]" }]);
      const pending = await pendingEmbeddingItems(handle.sql, 10);
      expect(pending.map((row) => row.id)).toEqual(["mid", "old"]);
    });

    test("holds back a failed item until its retry is due", async () => {
      const now = new Date("2026-08-10T00:00:00Z");
      await recordEmbeddingFailure(handle.sql, "new", "provider said no", now);

      const soon = await pendingEmbeddingItems(handle.sql, 10, now);
      expect(soon.map((row) => row.id)).toEqual(["mid", "old"]);

      // One poisonous item must not park the queue, but it must come back.
      const later = new Date(now.getTime() + 10 * 60 * 1000);
      expect((await pendingEmbeddingItems(handle.sql, 10, later)).map((r) => r.id)).toContain(
        "new",
      );
    });

    test("backs off further on each successive failure", async () => {
      const now = new Date("2026-08-10T00:00:00Z");
      await recordEmbeddingFailure(handle.sql, "new", "first", now);
      await recordEmbeddingFailure(handle.sql, "new", "second", now);

      const rows = await handle.sql<{ failures: number; next_attempt_at: string }[]>`
        SELECT failures, next_attempt_at FROM embedding_failures WHERE item_id = 'new'
      `;
      expect(rows[0]?.failures).toBe(2);
      // First failure waits 60s; the second must wait longer than that.
      const scheduled = new Date(rows[0]?.next_attempt_at as string).getTime();
      expect(scheduled - now.getTime()).toBeGreaterThan(60_000);
    });

    test("a successful embedding clears an earlier failure", async () => {
      await recordEmbeddingFailure(handle.sql, "new", "transient", new Date());
      await insertEmbeddings(handle.sql, [{ itemId: "new", vector: "[1,0,0,0]" }]);
      expect(await embeddingCounts(handle.sql)).toMatchObject({ embedded: 1, failed: 0 });
    });

    test("respects the limit", async () => {
      expect(await pendingEmbeddingItems(handle.sql, 2)).toHaveLength(2);
    });
  });

  describe("rebuild", () => {
    test("discards vectors and moves the column to the new dimension", async () => {
      await seedItems([item("a", "2026-08-01", "one")]);
      await ensureItemEmbeddings(handle.sql, 4);
      await insertEmbeddings(handle.sql, [{ itemId: "a", vector: "[1,0,0,0]" }]);

      await rebuildItemEmbeddings(handle.sql, 8);

      expect(await itemEmbeddingsDimension(handle.sql)).toBe(8);
      expect(await embeddingCounts(handle.sql)).toMatchObject({ embedded: 0, pending: 1 });
    });

    test("accepts vectors at the new width afterwards", async () => {
      await seedItems([item("a", "2026-08-01", "one")]);
      await ensureItemEmbeddings(handle.sql, 4);
      await rebuildItemEmbeddings(handle.sql, 8);
      await insertEmbeddings(handle.sql, [{ itemId: "a", vector: "[1,2,3,4,5,6,7,8]" }]);
      expect(await embeddingCounts(handle.sql)).toMatchObject({ embedded: 1 });
    });

    test("rejects vectors at the old width, which is the guarantee the column exists for", async () => {
      await seedItems([item("a", "2026-08-01", "one")]);
      await ensureItemEmbeddings(handle.sql, 4);
      await rebuildItemEmbeddings(handle.sql, 8);
      await expect(
        insertEmbeddings(handle.sql, [{ itemId: "a", vector: "[1,0,0,0]" }]),
      ).rejects.toThrow();
    });

    test("works when the table does not exist yet", async () => {
      await rebuildItemEmbeddings(handle.sql, 6);
      expect(await itemEmbeddingsDimension(handle.sql)).toBe(6);
    });

    test("is idempotent, so an interrupted rebuild resumes", async () => {
      await rebuildItemEmbeddings(handle.sql, 6);
      await rebuildItemEmbeddings(handle.sql, 6);
      expect(await itemEmbeddingsDimension(handle.sql)).toBe(6);
    });

    test("leaves nothing half-done when the rebuild fails partway", async () => {
      // TRUNCATE and ALTER used to run as separate statements, so a failure
      // between them left the table empty and still at the old dimension while
      // embedding_model claimed otherwise.
      await seedItems([item("a", "2026-08-01", "one")]);
      await ensureItemEmbeddings(handle.sql, 4);
      await insertEmbeddings(handle.sql, [{ itemId: "a", vector: "[1,0,0,0]" }]);

      // The failure has to land *inside* the transaction, during TRUNCATE, or this tests nothing: a rejected dimension fails in
      // assertDimension before the transaction opens. A foreign key pointing at
      // the table makes TRUNCATE fail, which is exactly the shape of an
      // interruption partway through.
      await handle.sql.unsafe(
        "CREATE TABLE fk_probe (item_id text REFERENCES item_embeddings (item_id))",
      );
      await expect(rebuildItemEmbeddings(handle.sql, 8)).rejects.toThrow();
      await handle.sql.unsafe("DROP TABLE fk_probe");

      expect(await itemEmbeddingsDimension(handle.sql)).toBe(4);
      expect(await embeddingCounts(handle.sql)).toMatchObject({ embedded: 1 });
    });

    test("clears failures belonging to the discarded model", async () => {
      await seedItems([item("a", "2026-08-01", "one")]);
      await ensureItemEmbeddings(handle.sql, 4);
      await recordEmbeddingFailure(handle.sql, "a", "too long for the old model", new Date());

      await rebuildItemEmbeddings(handle.sql, 8);

      // The new model might embed it happily; holding it back for a day on the
      // strength of the old model's opinion would be wrong.
      expect(await embeddingCounts(handle.sql)).toMatchObject({ failed: 0, pending: 1 });
    });
  });

  describe("embedding_model", () => {
    test("is empty until embeddings are enabled", async () => {
      expect(await readEmbeddingModel(handle.sql)).toBeNull();
    });

    test("round-trips the active model", async () => {
      await writeEmbeddingModel(handle.sql, {
        provider: "openai-compatible",
        model: "bge-m3",
        dimensions: 1024,
      });
      expect(await readEmbeddingModel(handle.sql)).toEqual({
        provider: "openai-compatible",
        model: "bge-m3",
        dimensions: 1024,
      });
    });

    test("a second write replaces the first, because there is only ever one model", async () => {
      await writeEmbeddingModel(handle.sql, { provider: "p", model: "a", dimensions: 4 });
      await writeEmbeddingModel(handle.sql, { provider: "p", model: "b", dimensions: 8 });

      const rows = await handle.sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM embedding_model
      `;
      expect(rows[0]?.count).toBe(1);
      expect(await readEmbeddingModel(handle.sql)).toMatchObject({ model: "b", dimensions: 8 });
    });

    test("the schema itself forbids a second row", async () => {
      await handle.sql`
        INSERT INTO embedding_model (id, provider, model, dimensions)
        VALUES (true, 'p', 'a', 4)
      `;

      // Wrapped in a real promise rather than handed to expect().rejects
      // directly: a postgres.js query is a lazy thenable, and the matcher does
      // not drive it to completion.
      const second = async () =>
        handle.sql`
          INSERT INTO embedding_model (id, provider, model, dimensions)
          VALUES (false, 'p', 'b', 8)
        `;

      // One model per instance is a schema guarantee, not a convention that
      // callers are trusted to observe.
      await expect(second()).rejects.toThrow(/check constraint/);
    });
  });
});

describe("retryBackoffSeconds", () => {
  test("starts at a minute and doubles", () => {
    expect(retryBackoffSeconds(1)).toBe(60);
    expect(retryBackoffSeconds(2)).toBe(120);
    expect(retryBackoffSeconds(3)).toBe(240);
  });

  test("caps at a day, so a fixed provider recovers without being asked", () => {
    expect(retryBackoffSeconds(100)).toBe(24 * 60 * 60);
  });
});
