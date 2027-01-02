import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { sha256 } from "@tsuzuri/core";
import {
  attachModelTags,
  createDatabase,
  DEFAULT_USER_ID,
  ensureItemEmbeddings,
  insertEmbeddings,
  migrate,
  pendingEmbeddingItems,
  rebuildItemEmbeddings,
  suggestionsForReview,
  suggestTag,
  tagsOfItems,
  writeEmbeddingModel,
  writeEnrichment,
} from "@tsuzuri/db";
import {
  ITEM_SCHEMA,
  ITEM_SCHEMA_VERSION,
  listDerived,
  type Storage,
  writeEnrichments,
  writeParquet,
} from "@tsuzuri/store";

import { loadConfig } from "./config.ts";
import { createIngestion } from "./ingestion.ts";
import { memoryStorage } from "./testing.ts";

/**
 * What the models made, from PostgreSQL to storage and into a new database, as
 * the daemon does it: through its loads and not by calling derived.ts.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const url = (name: string) => `https://example.com/${name}`;
const idOf = (name: string) => sha256(url(name));
const [A, B, C] = ["a", "b", "c"].map(idOf) as [string, string, string];
const SPACE = { provider: "openai-compatible", model: "bge-m3", dimensions: 3 };

describeIfDb("what the models made", () => {
  let handle: ReturnType<typeof createDatabase>;
  let storage: Storage;
  /** While true, the storage takes nothing and gives nothing. */
  let away: boolean;
  let logged: string[];

  const newDatabase = async (space = SPACE) => {
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
    await ensureItemEmbeddings(handle.sql, space.dimensions);
    await writeEmbeddingModel(handle.sql, space);
  };

  beforeAll(() => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 6 });
  });
  afterAll(async () => {
    await handle?.close();
  });
  beforeEach(async () => {
    const memory = memoryStorage();
    away = false;
    const unlessAway = () => {
      if (away) throw new Error("storage is away");
    };
    storage = {
      ...memory,
      put: async (key, data) => {
        unlessAway();
        return memory.put(key, data);
      },
      get: async (key) => {
        unlessAway();
        return memory.get(key);
      },
      list: async (prefix) => {
        unlessAway();
        return memory.list(prefix);
      },
    };
    logged = [];
    await newDatabase();
    await writeItems("1", "a", "b");
  });

  async function writeItems(object: string, ...names: string[]): Promise<void> {
    const at = new Date("2026-11-20T10:00:00Z");
    const rows = names.map((name) => ({
      id: idOf(name),
      url: url(name),
      canonical_url: url(name),
      title: name,
      published_at: at,
      published_at_estimated: false,
      fetched_at: at,
      source_id: crypto.randomUUID(),
      schema_version: ITEM_SCHEMA_VERSION,
    }));
    await storage.put(`items/dt=2026-11-20/${object}.parquet`, writeParquet(rows, ITEM_SCHEMA));
  }

  const start = (signal?: AbortSignal) =>
    createIngestion({
      sql: handle.sql,
      storage,
      fetcher: async () => new Response(""),
      config: {
        ...loadConfig({ DATABASE_URL: DATABASE_URL as string }),
        SPOOL_ENABLED: false,
        SPOOL_DIR: "/nonexistent",
      },
      log: (message) => logged.push(message),
      loadSignal: signal,
    });

  const summarise = (itemId: string, summary: string, promptVersion = "summary.v1") =>
    writeEnrichment(handle.sql, {
      itemId,
      kind: "summary",
      model: "chat",
      promptVersion,
      content: { summary },
    });
  const suggest = async (itemId: string, tags: string[], candidates: string[]) => {
    const key = { model: "chat", promptVersion: "tags.v1" };
    await writeEnrichment(handle.sql, {
      itemId,
      kind: "tags",
      ...key,
      content: { tags, candidates },
    });
    await attachModelTags(handle.sql, itemId, tags);
    for (const word of candidates) {
      await suggestTag(handle.sql, word, word, key.model, key.promptVersion);
    }
  };
  const embed = (itemId: string, ...embedding: number[]) =>
    insertEmbeddings(handle.sql, [{ itemId, vector: JSON.stringify(embedding) }]);
  /** Let what was made so far have been made some minutes earlier. */
  const age = async (minutes: number) => {
    for (const table of ["enrichments", "item_tags", "item_embeddings", "unstored_embeddings"]) {
      await handle.sql`
        UPDATE ${handle.sql(table)} SET created_at = created_at - make_interval(mins => ${minutes})
      `;
    }
  };

  const summaries = async () =>
    Object.fromEntries(
      (
        await handle.sql<{ title: string; version: string; summary: string }[]>`
          SELECT i.title, e.prompt_version AS version, e.content->>'summary' AS summary
          FROM enrichments e JOIN items i ON i.id = e.item_id
          WHERE e.kind = 'summary' ORDER BY i.title, version
        `
      ).map((row) => [`${row.title} ${row.version}`, row.summary]),
    );
  const embeddings = async () =>
    Object.fromEntries(
      (
        await handle.sql<{ title: string; embedding: string }[]>`
          SELECT i.title, e.embedding::text AS embedding
          FROM item_embeddings e JOIN items i ON i.id = e.item_id ORDER BY i.title
        `
      ).map((row) => [row.title, JSON.parse(row.embedding) as number[]]),
    );
  const everything = async () => ({
    summaries: await summaries(),
    embeddings: await embeddings(),
    tags: [...(await tagsOfItems(handle.sql, DEFAULT_USER_ID, [A, B, C]))],
    suggestions: (await suggestionsForReview(handle.sql, DEFAULT_USER_ID, 1)).map(
      ({ slug, observations }) => [slug, observations],
    ),
    created: [
      ...(await handle.sql`
        SELECT item_id, kind, date_trunc('milliseconds', created_at)::text AS at
        FROM enrichments ORDER BY item_id, kind, prompt_version
      `),
    ],
  });
  const objects = async () => {
    const { enrichments, itemTags, embeddings: vectors } = await listDerived(storage);
    return [enrichments.length, itemTags.length, vectors.length];
  };

  test("a new database has it all without asking a model", async () => {
    const first = start();
    await first.loads.load();
    await first.tagging.create("rust", true);
    await first.tagging.create("Go", true);
    await summarise(A, "about a");
    await summarise(A, "about a, as an older prompt had it", "summary.v0");
    await suggest(A, ["rust"], ["wasm", "crypto"]);
    await suggest(B, ["rust", "go"], ["wasm"]);
    await first.tagging.reject("crypto");
    const go = (await tagsOfItems(handle.sql, DEFAULT_USER_ID, [B])).get(B);
    await first.tagging.change(go?.find((tag) => tag.name === "Go")?.id as string, {
      name: "Golang",
    });
    await embed(A, 0.1, 0.2, -0.3);
    await embed(B, 1, 0, 0.5);

    const before = await everything();
    expect(before.suggestions).toEqual([["wasm", 2]]);
    await first.loads.rebuild();
    expect(await everything()).toEqual(before);

    await newDatabase();
    const second = start();
    expect(second.derived.isCaughtUp()).toBe(false);
    await second.tagging.open();
    await second.loads.load();
    expect(second.derived.isCaughtUp()).toBe(true);
    expect(await everything()).toEqual(before);
    expect(await pendingEmbeddingItems(handle.sql, 10)).toEqual([]);
    // And there is nothing that storage would not have.
    const known = await objects();
    await second.loads.rebuild();
    expect(await objects()).toEqual(known);
  });

  test("an answer is not in storage without the tags it led to", async () => {
    const { loads, tagging } = start();
    await loads.load();
    await tagging.create("rust", true);
    await summarise(A, "a");
    await age(45);
    // Attached just now, but the answer goes with what is due.
    await suggest(A, ["rust"], []);
    await loads.load();
    expect(await objects()).toEqual([1, 1, 0]);
  });

  test("suggestions are counted also when a load got no further than the answers", async () => {
    await writeItems("2", "c");
    const first = start();
    await first.loads.load();
    // Like an answer from when words were kept as the model wrote them.
    await suggest(A, [], ["Ｗasm"]);
    // A word is counted also where it was a tag, but a tag is no suggestion.
    await suggest(C, ["wasm", "rust"], []);
    await first.loads.rebuild();
    await handle.sql`DELETE FROM tag_vocabulary`;
    await start().loads.load();
    expect((await everything()).suggestions).toEqual([["wasm", 2]]);
  });

  test("what gathered in three quarters of an hour is one object of each kind", async () => {
    const { loads, tagging } = start();
    await loads.load();
    await tagging.create("rust", true);
    await suggest(A, ["rust"], []);
    await embed(A, 1, 2, 3);
    await age(44);
    await summarise(A, "a");
    await summarise(B, "b");
    await loads.load();
    expect(await objects()).toEqual([0, 0, 0]);
    await age(1);
    await loads.load();
    expect(await objects()).toEqual([1, 1, 1]);
    await age(60);
    await loads.load();
    expect(await objects()).toEqual([1, 1, 1]);
  });

  test("what a storage does not take waits for the next load", async () => {
    const { loads } = start();
    await loads.load();
    await summarise(A, "a");
    await embed(A, 1, 2, 3);
    await age(60);
    const { put } = storage;
    storage.put = async () => {
      throw new Error("full");
    };
    await loads.load();
    expect(logged.at(-1)).toMatch(/derived: not written to storage.*full/);
    storage.put = put;
    await loads.load();
    expect(await objects()).toEqual([1, 0, 1]);
  });

  test("the newest answer counts, wherever it was written", async () => {
    const { loads } = start();
    await loads.load();
    await summarise(A, "first");
    await embed(A, 1, 0, 0);
    await loads.rebuild();
    await summarise(A, "second");
    await embed(A, 0, 1, 0);
    // Not in storage yet, which has the first.
    await start().loads.load();
    expect(await summaries()).toEqual({ "a summary.v1": "second" });
    await loads.rebuild();
    await newDatabase();
    await start().loads.load();
    expect(await summaries()).toEqual({ "a summary.v1": "second" });
    expect(await embeddings()).toEqual({ a: [0, 1, 0] });
  });

  test("what was pruned does not come back", async () => {
    const { loads, derived } = start();
    await loads.load();
    await summarise(A, "old", "summary.v0");
    await summarise(A, "new");
    await loads.rebuild();
    await summarise(B, "old, and not in storage", "summary.v0");

    const keep = [{ model: "chat", promptVersion: "summary.v1" }];
    away = true;
    await expect(derived.prune(keep)).rejects.toThrow(/away/);
    expect(Object.keys(await summaries())).toHaveLength(3);
    away = false;
    expect(await derived.prune(keep)).toBe(2);
    await loads.rebuild();
    await newDatabase();
    await start().loads.load();
    expect(await summaries()).toEqual({ "a summary.v1": "new" });
    expect(await derived.prune(keep)).toBe(0);
    // A prompt that is taken up again answers anew.
    await summarise(A, "old prompt, new answer", "summary.v0");
    await loads.rebuild();
    expect(await summaries()).toMatchObject({ "a summary.v0": "old prompt, new answer" });
  });

  /** Load into a new database while this article object cannot be read, and then repair it. */
  const loadAround = async (
    stuck: string,
    meanwhile: (ingestion: ReturnType<typeof start>) => Promise<unknown> = async () => {},
  ) => {
    const bytes = (await storage.get(stuck)) as Uint8Array;
    await storage.put(stuck, "broken");
    const ingestion = start();
    await ingestion.loads.load();
    expect(ingestion.loads.last()?.stoppedAt?.key).toBe(stuck);
    await meanwhile(ingestion);
    await storage.put(stuck, bytes);
    await ingestion.loads.load();
    expect(ingestion.loads.last()?.stoppedAt).toBeNull();
    return ingestion;
  };
  const SECOND = "items/dt=2026-11-20/2.parquet";

  test("nor does it when older answers are loaded after the pruning", async () => {
    await writeItems("2", "c");
    const first = start();
    await first.loads.load();
    for (const item of [A, C]) await summarise(item, "old", "summary.v0");
    await embed(C, 1, 2, 3);
    await first.loads.rebuild();
    const keep = [{ model: "chat", promptVersion: "summary.v1" }];
    await first.derived.prune(keep);
    await first.derived.restartEmbeddings(SPACE, () => rebuildItemEmbeddings(handle.sql, 3));

    await newDatabase();
    await loadAround(SECOND);
    expect(await summaries()).toEqual({});
    expect(await embeddings()).toEqual({});
  });

  test("nor when somebody prunes while answers are still being loaded", async () => {
    await writeItems("2", "c");
    const first = start();
    await first.loads.load();
    for (const item of [A, C]) await summarise(item, "old", "summary.v0");
    // Nothing in PostgreSQL will show that there is this one.
    await summarise(C, "older", "summary.v00");
    await summarise(C, "new");
    await first.loads.rebuild();
    await newDatabase();
    await loadAround(SECOND, async ({ derived }) => {
      expect(await derived.prune([{ model: "chat", promptVersion: "summary.v1" }])).toBe(1);
    });
    expect(await summaries()).toEqual({ "c summary.v1": "new" });
  });

  describe("starting over with the embeddings", () => {
    const restart = (ingestion: ReturnType<typeof start>, space: typeof SPACE) =>
      ingestion.derived.restartEmbeddings(space, async () => {
        await rebuildItemEmbeddings(handle.sql, space.dimensions);
        await writeEmbeddingModel(handle.sql, space);
      });

    test("with another model and back, the first one's are still there", async () => {
      const first = start();
      await first.loads.load();
      await embed(A, 1, 2, 3);
      await embed(B, 4, 5, 6);
      await first.loads.rebuild();

      const other = { ...SPACE, model: "another", dimensions: 2 };
      await restart(first, other);
      expect(await embeddings()).toEqual({});
      await embed(A, 1, 1);
      await first.loads.rebuild();
      await restart(first, SPACE);
      expect(await embeddings()).toEqual({ a: [1, 2, 3], b: [4, 5, 6] });

      await newDatabase(other);
      await start().loads.load();
      expect(await embeddings()).toEqual({ a: [1, 1] });
    });

    test("with the same model, what there was is not wanted any more", async () => {
      const { loads, ...rest } = start();
      await loads.load();
      await embed(A, 1, 2, 3);
      await embed(B, 4, 5, 6);
      await loads.rebuild();
      await restart({ loads, ...rest }, SPACE);
      await embed(A, 9, 9, 9);
      await loads.rebuild();
      await newDatabase();
      await start().loads.load();
      expect(await embeddings()).toEqual({ a: [9, 9, 9] });
    });

    test("what is not in storage yet is written there first", async () => {
      const ingestion = start();
      await ingestion.loads.load();
      await embed(A, 1, 2, 3);
      await restart(ingestion, { ...SPACE, model: "another" });
      await restart(ingestion, SPACE);
      expect(await embeddings()).toEqual({ a: [1, 2, 3] });
    });

    test("a switch that got stuck goes on, and asking for it again is no new start", async () => {
      const ingestion = start();
      await ingestion.loads.load();
      await embed(A, 1, 2, 3);
      const other = { ...SPACE, model: "another" };
      await restart(ingestion, other);
      const { get } = storage;
      storage.get = async (key) => {
        if (key.startsWith("derived/")) throw new Error("no route");
        return get(key);
      };
      expect(await restart(ingestion, SPACE)).toBe(false);
      expect(ingestion.derived.isCaughtUp()).toBe(false);
      expect(await restart(ingestion, SPACE)).toBe(false);
      storage.get = get;
      await ingestion.loads.load();
      expect(ingestion.derived.isCaughtUp()).toBe(true);
      expect(await embeddings()).toEqual({ a: [1, 2, 3] });
    });

    test("stopping ends the loading between two objects, and it goes on later", async () => {
      const ingestion = start();
      await ingestion.loads.load();
      await embed(A, 1, 2, 3);
      await restart(ingestion, { ...SPACE, model: "another" });
      const stop = new AbortController();
      const { get } = storage;
      storage.get = async (key) => {
        stop.abort();
        return get(key);
      };
      const clear = async () => {
        await rebuildItemEmbeddings(handle.sql, 3);
        await writeEmbeddingModel(handle.sql, SPACE);
      };
      expect(await ingestion.derived.restartEmbeddings(SPACE, clear, stop.signal)).toBe(false);
      expect(ingestion.derived.isCaughtUp()).toBe(false);
      expect(await embeddings()).toEqual({});
      storage.get = get;
      await ingestion.loads.load();
      expect(await embeddings()).toEqual({ a: [1, 2, 3] });
    });

    test("having loaded them does not mean that the answers are there", async () => {
      const first = start();
      await first.loads.load();
      await summarise(A, "a");
      await embed(A, 1, 2, 3);
      await first.loads.rebuild();
      await newDatabase({ ...SPACE, model: "another" });
      const next = start();
      const { list } = storage;
      storage.list = async (prefix) => {
        if (prefix.startsWith("derived/")) throw new Error("no route");
        return list(prefix);
      };
      await next.loads.load();
      storage.list = list;
      expect(await restart(next, SPACE)).toBe(true);
      expect(await embeddings()).toEqual({ a: [1, 2, 3] });
      expect(next.derived.isCaughtUp()).toBe(false);
      await next.loads.load();
      expect(next.derived.isCaughtUp()).toBe(true);
    });

    test("a load that is under way does not mix in the old model's", async () => {
      const first = start();
      await first.loads.load();
      await embed(A, 1, 2, 3);
      await first.loads.rebuild();
      const { get } = storage;
      let reading = () => {};
      const isReading = new Promise<void>((resolve) => {
        reading = resolve;
      });
      storage.get = async (key) => {
        if (key.startsWith("derived/embeddings/")) {
          reading();
          await Bun.sleep(100);
        }
        return get(key);
      };
      const rebuilding = first.loads.rebuild();
      await isReading;
      await restart(first, { ...SPACE, model: "another" });
      await rebuilding;
      expect(await embeddings()).toEqual({});
    });

    test("those of articles that are still to come are loaded with them", async () => {
      await writeItems("2", "c");
      const first = start();
      await first.loads.load();
      await embed(C, 1, 2, 3);
      await first.loads.rebuild();
      await newDatabase({ ...SPACE, model: "another" });
      await loadAround(SECOND, (ingestion) => restart(ingestion, SPACE));
      expect(await embeddings()).toEqual({ c: [1, 2, 3] });
    });

    test("nothing is thrown away while the storage does not answer", async () => {
      const ingestion = start();
      await ingestion.loads.load();
      await embed(A, 1, 2, 3);
      away = true;
      for (const space of [SPACE, { ...SPACE, model: "another" }]) {
        await expect(restart(ingestion, space)).rejects.toThrow(/away/);
      }
      expect(await embeddings()).toEqual({ a: [1, 2, 3] });
    });
  });

  test("an object that makes no sense costs only itself", async () => {
    const first = start();
    await first.loads.load();
    await summarise(A, "a");
    await embed(A, 1, 2, 3);
    await first.loads.rebuild();
    for (const key of (await listDerived(storage)).enrichments) await storage.put(key, "broken");
    await newDatabase();
    const second = start();
    await second.loads.load();
    expect(logged.join("\n")).toMatch(/derived: cannot read .*left out/);
    expect(second.derived.isCaughtUp()).toBe(true);
    expect(await embeddings()).toEqual({ a: [1, 2, 3] });
    expect(await summaries()).toEqual({});
  });

  test("so does one that PostgreSQL does not take", async () => {
    const first = start();
    await first.loads.load();
    await summarise(A, "a");
    await embed(A, 1, 2, 3);
    // Valid JSON, but no text in PostgreSQL can hold it.
    const row = { itemId: B, kind: "summary" as const, model: "chat", createdAt: new Date() };
    const content = { summary: "b\u0000" };
    await writeEnrichments(
      storage,
      [{ ...row, promptVersion: "summary.v1", content }],
      new Date("2026-11-01"),
    );
    await first.loads.rebuild();
    await newDatabase();
    const second = start();
    await second.loads.load();
    expect(logged.join("\n")).toMatch(/PostgreSQL does not take it: .*left out/);
    expect(second.derived.isCaughtUp()).toBe(true);
    expect(await embeddings()).toEqual({ a: [1, 2, 3] });
    expect(await summaries()).toEqual({ "a summary.v1": "a" });
  });

  test("while the storage does not give it, no model is asked for it again", async () => {
    const first = start();
    await first.loads.load();
    await summarise(A, "a");
    await first.loads.rebuild();
    await newDatabase();
    const second = start();
    const { get } = storage;
    storage.get = async (key) => {
      if (key.startsWith("derived/")) throw new Error("no route");
      return get(key);
    };
    await second.loads.load();
    expect(second.loads.last()).toMatchObject({ inserted: 2, stoppedAt: null });
    expect(second.derived.isCaughtUp()).toBe(false);
    storage.get = get;
    await second.loads.load();
    expect(second.derived.isCaughtUp()).toBe(true);
    expect(await summaries()).toEqual({ "a summary.v1": "a" });
  });

  test("what is about an article that is still to come is loaded with it", async () => {
    await writeItems("2", "c");
    const first = start();
    await first.loads.load();
    for (const [item, name] of [
      [A, "a"],
      [C, "c"],
    ] as const) {
      await summarise(item, name);
      await embed(item, 1, 2, 3);
    }
    await first.loads.rebuild();

    await newDatabase();
    let midway = {};
    const { derived } = await loadAround(SECOND, async () => {
      midway = await summaries();
    });
    expect(midway).toEqual({ "a summary.v1": "a" });
    expect(derived.isCaughtUp()).toBe(true);
    expect(await summaries()).toEqual({ "a summary.v1": "a", "c summary.v1": "c" });
    expect(Object.keys(await embeddings())).toEqual(["a", "c"]);
  });

  test("a load that runs out of time goes on with the next one", async () => {
    const first = start();
    await first.loads.load();
    await summarise(A, "a");
    await first.loads.rebuild();
    await newDatabase();
    const over = start(AbortSignal.abort());
    await over.loads.load();
    expect(over.derived.isCaughtUp()).toBe(false);
    await start().loads.load();
    expect(await summaries()).toEqual({ "a summary.v1": "a" });
  });

  test("a second process does not write what the first is writing", async () => {
    const [one, two] = [start(), start()];
    await one.loads.load();
    for (const item of [A, B]) await summarise(item, "s");
    await age(60);
    await Promise.all([one.loads.load(), two.loads.load(), one.derived.flushAll()]);
    expect(await objects()).toEqual([1, 0, 0]);
  });
});
