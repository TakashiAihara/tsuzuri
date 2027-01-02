import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ItemsResponse,
  ItemsStatePatch,
  ItemsTarget,
  SearchResponse,
  TagOperation,
  TagsResponse,
  UnreadResponse,
} from "@tsuzuri/api";
import { createCollector } from "@tsuzuri/collector";
import { createDatabase, DEFAULT_USER_ID, migrate } from "@tsuzuri/db";
import { fileStorage } from "@tsuzuri/store";

import { createApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import { createClusteringService } from "./enrich/clustering.ts";
import { createEmbeddingService } from "./enrich/embeddings.ts";
import { createEnrichmentService } from "./enrich/enrichment.ts";
import { createInterestService } from "./enrich/interest.ts";
import { createItemStates } from "./item-state.ts";
import { createLoader } from "./load/loader.ts";
import { createLoadRunner } from "./load/runner.ts";
import { createSubscriptions } from "./subscriptions.ts";
import { createTagging } from "./tagging.ts";
import { derivedForTest } from "./testing.ts";

/**
 * Reading a day of feeds through the API: a list by label, page after page,
 * how much is left, and all of it marked read at once.
 *
 * What the tests keep coming back to is that a list, its count and marking it
 * read agree on what is in it.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const id = (name: string) => Buffer.from(name.padEnd(32, ".")).toString("hex");
const name = (itemId: string) => Buffer.from(itemId, "hex").toString().replace(/\.+$/, "");

describeIfDb("reading", () => {
  let handle: ReturnType<typeof createDatabase>;
  let app: ReturnType<typeof createApi>;
  let storageDir: string;
  /** Subscriptions by name. */
  const feeds: Record<string, string> = {};

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 4 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
    for (const [feed, labels] of [
      ["wire", ["News"]],
      ["outlet", ["Tech", "Morning"]],
      ["blog", ["Tech"]],
      ["loose", []],
    ] as const) {
      const [row] = await handle.sql<{ id: string }[]>`
        INSERT INTO sources (user_id, kind, url, labels)
        VALUES (${DEFAULT_USER_ID}, 'feed', ${`https://${feed}.example/feed`}, ${[...labels]})
        RETURNING id
      `;
      feeds[feed] = row?.id as string;
    }

    storageDir = await mkdtemp(join(tmpdir(), "tsuzuri-reading-"));
    const storage = fileStorage(storageDir);
    const config = loadConfig({ DATABASE_URL: DATABASE_URL as string });
    const sql = handle.sql;
    const embeddings = createEmbeddingService({ sql, config, derived: derivedForTest(sql) });
    const interest = createInterestService({ sql, config, embeddings });
    app = createApi({
      db: handle.db,
      sql,
      config,
      embeddings,
      interest,
      clustering: createClusteringService({ sql, config, embeddings }),
      enrichment: createEnrichmentService({
        sql,
        config,
        interest,
        provider: null,
        derived: derivedForTest(sql),
      }),
      subscriptions: createSubscriptions({ sql, storage, log: () => {} }),
      itemStates: createItemStates({
        sql,
        storage,
        spoolDir: join(storageDir, ".spool"),
        log: () => {},
      }),
      tagging: createTagging({
        sql,
        storage,
        spoolDir: join(storageDir, ".spool"),
        log: () => {},
      }),
      collector: createCollector({ storage, fetcher: fetch, degradeAfterFailures: 3 }),
      preview: async () => ({ items: [] }),
      loads: createLoadRunner(createLoader({ sql, storage, log: () => {} })),
    });
  });

  afterAll(async () => {
    await handle?.close();
    if (storageDir) await rm(storageDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await handle.sql`TRUNCATE items, item_state, clusters, tags, tag_decisions CASCADE`;
  });

  async function add(item: string, feed: string, publishedAt: string, contentHtml = "") {
    await handle.sql`
      INSERT INTO items (id, url, canonical_url, title, published_at, content_html, search_text)
      VALUES (${id(item)}, ${`https://e.com/${item}`}, ${`https://e.com/${item}`}, ${item},
              ${publishedAt}, ${contentHtml}, ${item})
    `;
    await handle.sql`
      INSERT INTO item_sources (item_id, source_id) VALUES (${id(item)}, ${feeds[feed] as string})
    `;
  }

  /** The first item represents the story. */
  async function story(...members: string[]) {
    const [cluster] = await handle.sql<{ id: string }[]>`
      INSERT INTO clusters (representative_item_id, size, first_published_at, last_published_at)
      VALUES (${id(members[0] as string)}, ${members.length}, now(), now())
      RETURNING id
    `;
    for (const member of members) {
      await handle.sql`
        INSERT INTO item_clusters (item_id, cluster_id)
        VALUES (${id(member)}, ${cluster?.id as string})
      `;
    }
  }

  async function get<T>(path: string): Promise<T> {
    const response = await app.fetch(new Request(`http://test${path}`));
    const body = await response.json();
    if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(body)}`);
    return body as T;
  }
  const list = (query: string) => get<ItemsResponse>(`/items?${query}`);
  const shown = async (query: string) => (await list(query)).items.map((item) => name(item.id));
  const unread = () => get<UnreadResponse>("/unread");

  async function mark(patch: ItemsStatePatch): Promise<string[]> {
    const response = await app.fetch(
      new Request("http://test/items/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      }),
    );
    const body = (await response.json()) as { changed: string[]; error?: unknown };
    if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(body.error)}`);
    return body.changed.map(name).sort();
  }

  describe("a list", () => {
    test("by label holds what any subscription under it carries", async () => {
      await add("a", "outlet", "2026-12-01T03:00:00Z");
      await add("b", "blog", "2026-12-01T02:00:00Z");
      await add("c", "wire", "2026-12-01T01:00:00Z");
      expect(await shown("label=Tech")).toEqual(["a", "b"]);
      expect(await shown("label=Morning")).toEqual(["a"]);
      // Labels are told apart by case, and one nobody uses is just empty.
      expect(await shown("label=tech")).toEqual([]);
    });

    test("continues behind an item, whatever was read in between", async () => {
      for (const [index, item] of ["a", "b", "c", "d", "e"].entries()) {
        await add(item, "blog", `2026-12-01T0${9 - index}:00:00Z`);
      }
      expect(await shown("limit=2")).toEqual(["a", "b"]);
      await mark({ read: true, ids: [id("a"), id("b")] });
      expect(await shown(`limit=2&after=${id("b")}`)).toEqual(["c", "d"]);
      expect(await shown(`limit=2&after=${id("d")}`)).toEqual(["e"]);
      expect(await shown(`limit=9&order=oldest&after=${id("d")}`)).toEqual(["c"]);
    });

    test("continues through items published at the same moment", async () => {
      // A feed with dates and no times gives a whole day one instant.
      for (const item of ["a", "b", "c", "d"]) await add(item, "blog", "2026-12-01T00:00:00Z");
      for (const order of ["newest", "oldest"]) {
        const seen: string[] = [];
        let after = "";
        for (let page = 0; page < 5; page++) {
          const { items } = await list(`limit=1&order=${order}${after}`);
          const last = items.at(-1);
          if (!last) break;
          seen.push(name(last.id));
          after = `&after=${last.id}`;
        }
        expect(seen.toSorted()).toEqual(["a", "b", "c", "d"]);
      }
    });

    test("of starred items holds the read ones, and a report its story would hide", async () => {
      await add("wire-copy", "wire", "2026-12-01T01:00:00Z");
      await add("outlet-copy", "outlet", "2026-12-01T02:00:00Z");
      await story("wire-copy", "outlet-copy");
      await handle.sql`
        INSERT INTO item_state (user_id, item_id, read_at, starred_at)
        VALUES (${DEFAULT_USER_ID}, ${id("outlet-copy")}, now(), now())
      `;
      expect(await shown("starred=true")).toEqual(["outlet-copy"]);
    });

    test("says which subscriptions carry an item, and shows its picture", async () => {
      await add(
        "a",
        "blog",
        "2026-12-01T00:00:00Z",
        '<p>x</p><img width="1" src="https://s.example/p.gif"><img src="https://c.example/a.jpg?x=1&amp;y=2">',
      );
      const { items } = await list("");
      expect(items[0]?.sourceIds).toEqual([feeds.blog as string]);
      expect(items[0]?.imageUrl).toBe("https://c.example/a.jpg?x=1&y=2");
      expect(items[0]?.publishedAt).toBe("2026-12-01T00:00:00.000Z");

      // The picture its subscription names stands before one that is only in it.
      await handle.sql`UPDATE items SET image_url = 'https://c.example/own.jpg'`;
      expect((await list("")).items[0]?.imageUrl).toBe("https://c.example/own.jpg");
    });

    test("refuses combinations that cannot mean anything", async () => {
      for (const query of [
        `label=Tech&sourceId=${feeds.blog}`,
        "sort=score&order=oldest",
        `sort=score&after=${id("a")}`,
        "sort=score&starred=true",
        `sort=score&tag=${crypto.randomUUID()}`,
        `label=Tech&tag=${crypto.randomUUID()}`,
        "tag=rust",
        `after=${id("missing")}`,
        "label=%20",
      ]) {
        const response = await app.fetch(new Request(`http://test/items?${query}`));
        expect([query, response.status]).toEqual([query, 400]);
      }
    });
  });

  describe("a story reported in several places", () => {
    beforeEach(async () => {
      await add("wire-copy", "wire", "2026-12-01T01:00:00Z");
      await add("outlet-copy", "outlet", "2026-12-01T02:00:00Z");
      await add("blog-copy", "blog", "2026-12-01T03:00:00Z");
      await story("wire-copy", "outlet-copy", "blog-copy");
      await add("other", "blog", "2026-12-01T01:30:00Z");
    });

    test("is one row in a label whose feeds do not carry its representative", async () => {
      // The stored representative came through the wire, which is not under
      // Tech. The story must not be missing there, nor be there twice.
      expect(await shown("label=Tech")).toEqual(["outlet-copy", "other"]);
      expect(await shown("label=News")).toEqual(["wire-copy"]);
      expect(await shown("")).toEqual(["other", "wire-copy"]);
    });

    test("does not come back under its next report once it is read", async () => {
      await mark({ read: true, ids: [id("outlet-copy")], scope: "item" });
      expect(await shown("label=Tech")).toEqual(["other"]);
    });
  });

  describe("unread counts", () => {
    test("are the number of rows each list shows", async () => {
      await add("wire-copy", "wire", "2026-12-01T01:00:00Z");
      await add("outlet-copy", "outlet", "2026-12-01T02:00:00Z");
      await add("blog-copy", "blog", "2026-12-01T03:00:00Z");
      await story("wire-copy", "outlet-copy", "blog-copy");
      await add("alone", "blog", "2026-12-01T01:30:00Z");
      await story("alone");
      await add("loose", "loose", "2026-12-01T01:40:00Z");

      const agree = async () => {
        const counts = await unread();
        const rows = async (query: string) => (await shown(`limit=500&${query}`)).length;
        expect(counts.total).toBe(await rows(""));
        for (const label of ["News", "Tech", "Morning"]) {
          const count = counts.labels.find((entry) => entry.label === label)?.unread ?? 0;
          expect([label, count]).toEqual([label, await rows(`label=${label}`)]);
        }
        for (const source of Object.values(feeds)) {
          const count = counts.sources.find((entry) => entry.id === source)?.unread ?? 0;
          expect(count).toBe(await rows(`sourceId=${source}`));
        }
        return counts;
      };

      expect((await agree()).total).toBe(3);
      // Read as a story, then as single reports, which leaves a story whose
      // row is read and whose other reports are not.
      await mark({ read: true, ids: [id("alone")] });
      await agree();
      await mark({ read: true, ids: [id("wire-copy")], scope: "item" });
      await agree();
      await mark({ read: true, ids: [id("outlet-copy")], scope: "item" });
      await agree();
    });

    test("leave out what no subscription carries any more", async () => {
      await handle.sql`
        INSERT INTO items (id, url, canonical_url, published_at)
        VALUES (${id("orphan")}, 'https://e.com/o', 'https://e.com/o', now())
      `;
      expect(await unread()).toEqual({ total: 0, labels: [], sources: [] });
    });
  });

  describe("marking a list read", () => {
    test("takes the whole list, not only the page that was shown", async () => {
      for (const item of ["a", "b", "c"]) await add(item, "blog", "2026-12-01T00:00:00Z");
      await add("d", "wire", "2026-12-01T00:00:00Z");
      const { asOf } = await list("label=Tech&limit=1");
      expect(await mark({ read: true, until: asOf, label: "Tech" })).toEqual(["a", "b", "c"]);
      expect(await shown("")).toEqual(["d"]);
    });

    test("leaves what arrived after the list was read", async () => {
      await add("seen", "blog", "2026-12-01T00:00:00Z");
      const { asOf } = await list("");
      // Published earlier than what was shown, as a slow feed delivers it.
      await add("late", "blog", "2026-11-01T00:00:00Z");
      expect(await mark({ read: true, until: asOf })).toEqual(["seen"]);
      expect(await shown("")).toEqual(["late"]);
    });

    test("leaves what was being stored while the list was read", async () => {
      await add("seen", "blog", "2026-12-01T00:00:00Z");
      let asOf = "";
      await handle.sql.begin(async (tx) => {
        await tx`
          INSERT INTO items (id, url, canonical_url, published_at)
          VALUES (${id("in-flight")}, 'https://e.com/f', 'https://e.com/f', '2026-12-01')
        `;
        await tx`
          INSERT INTO item_sources (item_id, source_id)
          VALUES (${id("in-flight")}, ${feeds.blog as string})
        `;
        const shownThen = await list("");
        expect(shownThen.items.map((item) => name(item.id))).toEqual(["seen"]);
        asOf = shownThen.asOf;
      });
      expect(await mark({ read: true, until: asOf })).not.toContain("in-flight");
    });

    test("can be taken back exactly", async () => {
      await add("a", "blog", "2026-12-01T00:00:00Z");
      await add("read-before", "blog", "2026-12-01T00:00:00Z");
      await mark({ read: true, ids: [id("read-before")] });
      const before = (await list("unread=false")).items.find((i) => name(i.id) === "read-before");

      const { asOf } = await list("");
      const changed = await mark({ read: true, until: asOf });
      expect(changed).toEqual(["a"]);
      expect(await mark({ read: false, ids: changed.map(id), scope: "item" })).toEqual(["a"]);

      expect(await shown("")).toEqual(["a"]);
      const after = (await list("unread=false")).items.find((i) => name(i.id) === "read-before");
      expect(after?.readAt).toBe(before?.readAt as string);
    });

    test("stops at an item, which stays as it is", async () => {
      for (const [index, item] of ["a", "b", "c", "d"].entries()) {
        await add(item, "blog", `2026-12-01T0${9 - index}:00:00Z`);
      }
      const { asOf } = await list("");
      expect(await mark({ read: true, until: asOf, olderThan: id("c") })).toEqual(["d"]);
      expect(await mark({ read: true, until: asOf, newerThan: id("b") })).toEqual(["a"]);
      expect(await shown("")).toEqual(["b", "c"]);
    });

    test("goes by the row of a story, not by a report hidden behind it", async () => {
      // The story's row stands at 09:00; one of its reports is from 01:00.
      await add("wire-copy", "wire", "2026-12-01T09:00:00Z");
      await add("outlet-copy", "outlet", "2026-12-01T01:00:00Z");
      await story("wire-copy", "outlet-copy");
      await add("focus", "blog", "2026-12-01T05:00:00Z");
      await add("below", "blog", "2026-12-01T03:00:00Z");
      const { asOf } = await list("");
      expect(await mark({ read: true, until: asOf, olderThan: id("focus") })).toEqual(["below"]);
      expect(await mark({ read: true, until: asOf, newerThan: id("focus") })).toEqual([
        "outlet-copy",
        "wire-copy",
      ]);
    });

    test("goes by every report in one subscription, which is not collapsed", async () => {
      // Two reports of a story can end up in one feed when a second feed
      // delivers an item that was stored already.
      await add("top", "blog", "2026-12-01T09:00:00Z");
      await add("focus", "blog", "2026-12-01T05:00:00Z");
      await add("bottom", "blog", "2026-12-01T01:00:00Z");
      await story("bottom", "top");
      const { asOf } = await list("");
      expect(await shown(`sourceId=${feeds.blog}`)).toEqual(["top", "focus", "bottom"]);
      expect(
        await mark({
          read: true,
          until: asOf,
          sourceId: feeds.blog as string,
          newerThan: id("focus"),
        }),
      ).toContain("top");
    });

    test("ignores an id there is no item for", async () => {
      expect(await mark({ read: true, ids: [id("nothing")], scope: "item" })).toEqual([]);
      expect(await mark({ read: true, ids: [id("nothing")] })).toEqual([]);
    });

    test("a glance reads the story, and every listing says that it was one", async () => {
      await add("wire-copy", "wire", "2026-12-01T01:00:00Z");
      await add("outlet-copy", "outlet", "2026-12-01T02:00:00Z");
      await story("wire-copy", "outlet-copy");
      await add("opened", "blog", "2026-12-01T00:00:00Z");
      expect(await mark({ read: true, glanced: true, ids: [id("wire-copy")] })).toEqual([
        "outlet-copy",
        "wire-copy",
      ]);
      await mark({ read: true, ids: [id("opened")] });
      const glances = async () =>
        Object.fromEntries(
          (await list("unread=false")).items.map((item) => [name(item.id), item.glanced]),
        );
      expect(await shown("")).toEqual([]);
      expect(await glances()).toEqual({ "wire-copy": true, opened: false });
    });

    test("refuses a request that names neither items nor a moment", async () => {
      for (const patch of [
        { read: true },
        // Everything would come back unread at once, and nobody means that.
        { read: false, until: "2026-12-01T00:00:00Z" },
        { read: true, ids: [id("a").slice(0, 8)] },
        { read: false, ids: [id("a")], glanced: true },
        { read: true, until: "yesterday" },
        { read: true, until: "0000-01-01T00:00:00Z" },
        { read: true, until: "2026-12-01T00:00:00Z", label: "Tech", sourceId: feeds.blog },
      ]) {
        const response = await app.fetch(
          new Request("http://test/items/state", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(patch),
          }),
        );
        expect([patch, response.status]).toEqual([patch, 400]);
      }
    });
  });

  describe("by tag", () => {
    async function post<T>(path: string, body: unknown): Promise<T> {
      const response = await app.fetch(
        new Request(`http://test${path}`, { method: "POST", body: JSON.stringify(body) }),
      );
      const answer = await response.json();
      if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(answer)}`);
      return answer as T;
    }
    const tag = async (target: ItemsTarget, label: string) =>
      (await post<TagOperation>("/items/tags", { target, add: [{ name: label }] })).changed;
    const count = async (target: ItemsTarget) =>
      (await post<{ count: number }>("/items/find", { target })).count;
    const tags = async () => (await get<TagsResponse>("/tags")).tags;
    const idOf = async (label: string) =>
      (await tags()).find((one) => one.name === label)?.id as string;

    test("a list holds the read ones, and a report its story would hide", async () => {
      await add("wire-copy", "wire", "2026-12-01T01:00:00Z");
      await add("outlet-copy", "outlet", "2026-12-01T02:00:00Z");
      await story("wire-copy", "outlet-copy");
      await tag({ ids: [id("outlet-copy")] }, "x");
      await mark({ read: true, ids: [id("outlet-copy")] });
      const x = await idOf("x");
      expect(await shown(`tag=${x}`)).toEqual(["outlet-copy"]);
      expect(await shown(`tag=${x}&unread=true`)).toEqual([]);
      // The tag is on that report and not on the row that stands for the story.
      const { items } = await list("unread=false");
      expect(items.map((item) => [name(item.id), item.tags])).toEqual([["wire-copy", []]]);
    });

    test("counts are the number of rows its list shows", async () => {
      for (const item of ["a", "b", "c"]) await add(item, "blog", "2026-12-01T00:00:00Z");
      await story("a", "b");
      await tag({ ids: ["a", "b", "c"].map(id) }, "x");
      await mark({ read: true, ids: [id("c")], scope: "item" });
      const [x] = await tags();
      expect(await shown(`tag=${x?.id}`)).toHaveLength(x?.items as number);
      expect(await shown(`tag=${x?.id}&unread=true`)).toHaveLength(x?.unread as number);
      expect([x?.items, x?.unread]).toEqual([3, 2]);
    });

    test("a tagged list is marked read as it is shown", async () => {
      for (const item of ["a", "b", "c"]) await add(item, "blog", "2026-12-01T00:00:00Z");
      await story("a", "b");
      await tag({ ids: [id("b"), id("c")] }, "x");
      const x = await idOf("x");
      const { asOf } = await list(`tag=${x}&unread=true`);
      expect(await mark({ read: true, until: asOf, tag: x })).toContain("b");
      expect(await shown(`tag=${x}&unread=true`)).toEqual([]);
    });

    test("everything in a list is tagged as it was shown, not only the page", async () => {
      for (const item of ["a", "b", "c"]) await add(item, "blog", "2026-12-01T00:00:00Z");
      await add("elsewhere", "wire", "2026-12-01T00:00:00Z");
      const { asOf } = await list("label=Tech&limit=1");
      await add("late", "blog", "2026-12-01T00:00:00Z");
      // Reading on does not take a row out of what was selected.
      await mark({ read: true, ids: [id("a")] });
      const target = { list: { show: "unread" as const, label: "Tech" }, until: asOf };
      expect(await count(target)).toBe(3);
      expect(await tag(target, "x")).toBe(3);
      expect((await shown(`tag=${await idOf("x")}`)).toSorted()).toEqual(["a", "b", "c"]);
    });

    test("a story's row is tagged and not the reports behind it", async () => {
      await add("wire-copy", "wire", "2026-12-01T01:00:00Z");
      await add("outlet-copy", "outlet", "2026-12-01T02:00:00Z");
      await story("wire-copy", "outlet-copy");
      const { asOf } = await list("");
      expect(await tag({ list: { show: "all" }, until: asOf }, "row")).toBe(1);
      expect(await shown(`tag=${await idOf("row")}`)).toEqual(["wire-copy"]);
      expect(await tag({ list: { show: "all", collapse: false }, until: asOf }, "all")).toBe(2);
    });

    test("everything in a search is tagged, however old and however many", async () => {
      for (let n = 0; n < 120; n += 1) await add(`rust ${n}`, "blog", "2020-01-01T00:00:00Z");
      await add("go", "blog", "2026-12-01T00:00:00Z");
      const { asOf, results } = await get<SearchResponse>("/search?q=rust&limit=10");
      expect(results).toHaveLength(10);
      expect(await tag({ search: { q: "rust" }, until: asOf }, "x")).toBe(120);
      const x = await idOf("x");
      const within = await get<SearchResponse>(`/search?q=rust&tag=${x}&limit=5`);
      expect(within.results).toHaveLength(5);
      expect(within.results[0]?.tags).toEqual([{ id: x, name: "x", by: "person" }]);
      expect((await get<SearchResponse>(`/search?q=go&tag=${x}`)).results).toEqual([]);
    });

    test("a tag that is gone has no list, and nothing is done to what it was on", async () => {
      await add("a", "blog", "2026-12-01T00:00:00Z");
      await tag({ ids: [id("a")] }, "x");
      const x = await idOf("x");
      const { asOf } = await list(`tag=${x}`);
      await app.fetch(new Request(`http://test/tags/${x}`, { method: "DELETE" }));
      await expect(list(`tag=${x}`)).rejects.toThrow("404");
      await expect(get(`/search?q=a&tag=${x}`)).rejects.toThrow("404");
      await expect(mark({ read: true, until: asOf, tag: x })).rejects.toThrow("404");
      await expect(count({ list: { show: "all", tag: x }, until: asOf })).rejects.toThrow("404");
    });

    test("refuses what cannot be meant", async () => {
      const until = "2026-12-01T00:00:00Z";
      const target = { ids: [id("a")] };
      for (const body of [
        { target },
        { target, add: [] },
        { target, add: [{ name: " " }] },
        { target, add: [{ name: "x".repeat(101) }] },
        { target: { ids: ["abc"] }, add: [{ name: "x" }] },
        { target: { list: { show: "all" } }, add: [{ name: "x" }] },
        { target: { search: { q: " " }, until }, add: [{ name: "x" }] },
        { target: { search: { q: "a\u0000" }, until }, add: [{ name: "x" }] },
        { target: { search: { q: "a ".repeat(33) }, until }, add: [{ name: "x" }] },
        { target: { ids: Array(20_001).fill(id("a")) }, add: [{ name: "x" }] },
        {
          target: { list: { show: "all", label: "Tech", tag: crypto.randomUUID() }, until },
          add: [{ name: "x" }],
        },
      ]) {
        await expect(post("/items/tags", body)).rejects.toThrow("400");
      }
      const missing = { target, add: [{ id: crypto.randomUUID() }] };
      await add("a", "blog", until);
      await expect(post("/items/tags", missing)).rejects.toThrow("404");
      expect(await tags()).toEqual([]);
    });
  });

  test("reading one report says which others of its story were read with it", async () => {
    await add("one", "blog", "2026-07-02T00:00:00Z");
    await add("two", "wire", "2026-07-01T00:00:00Z");
    await story("one", "two");
    const change = async (body: object) => {
      const response = await app.fetch(
        new Request(`http://test/items/${id("one")}/state`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return ((await response.json()) as { story: string[] }).story;
    };
    expect(await change({ read: true })).toEqual([id("two")]);
    expect(await change({ starred: true })).toEqual([]);
    expect(await change({ read: false, scope: "item" })).toEqual([]);
  });

  test("search is restricted by label, and its hits say whether they are read", async () => {
    await add("findme-one", "blog", "2026-12-01T00:00:00Z");
    await add("findme-two", "wire", "2026-12-01T00:00:00Z");
    await mark({ read: true, ids: [id("findme-one")] });
    const { results } = await get<{ results: { id: string; readAt: string | null }[] }>(
      "/search?q=findme&label=Tech",
    );
    expect(results.map((hit) => name(hit.id))).toEqual(["findme-one"]);
    expect(results[0]?.readAt).not.toBeNull();
  });

  test("a write from another site's page changes nothing", async () => {
    await add("a", "blog", "2026-12-01T00:00:00Z");
    const response = await app.fetch(
      new Request("http://test/items/state", {
        method: "POST",
        // What a page may send without the browser asking the daemon first.
        headers: { "content-type": "text/plain", origin: "https://evil.example" },
        body: JSON.stringify({ read: true, ids: [id("a")] }),
      }),
    );
    expect(response.status).toBe(403);
    expect(await shown("")).toEqual(["a"]);
  });
});
