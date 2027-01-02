import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctorStorageSchema, type PreviewResponse, previewResponseSchema } from "@tsuzuri/api";
import { collectOnce, collectorConfigSchema, type Fetcher } from "@tsuzuri/collector";
import { sha256 } from "@tsuzuri/core";
import { createDatabase, migrate } from "@tsuzuri/db";
import { fileStorage, type Storage } from "@tsuzuri/store";

import { createApi } from "./api.ts";

import { loadConfig } from "./config.ts";
import { createClusteringService } from "./enrich/clustering.ts";
import { createEmbeddingService } from "./enrich/embeddings.ts";
import { createEnrichmentService } from "./enrich/enrichment.ts";
import { createInterestService } from "./enrich/interest.ts";
import { createIngestion } from "./ingestion.ts";
import { derivedForTest } from "./testing.ts";

/**
 * The API fetching through the collector and filling PostgreSQL through the
 * loader. Real PostgreSQL, a real file store in a temp dir, and a fake fetcher
 * serving RSS. The collector and the load runner come from createIngestion,
 * the daemon's own wiring, so each flush is followed by a load as in
 * production.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const FEED = "http://127.0.0.1/feeds/animals.xml";
const BROKEN_FEED = "http://127.0.0.1/feeds/broken.xml";
const PAGE = "http://127.0.0.1/news/";

type Entry = { slug: string; title: string; pubDate: string; image?: string };

const ENTRIES: Entry[] = [
  {
    slug: "alpha",
    title: "Ferrets of the Andes",
    pubDate: "Sat, 07 Nov 2026 09:00:00 GMT",
    image: "/ferret.jpg",
  },
  { slug: "beta", title: "Numbat migration", pubDate: "Fri, 06 Nov 2026 09:00:00 GMT" },
  { slug: "gamma", title: "Okapi sighting", pubDate: "Thu, 05 Nov 2026 09:00:00 GMT" },
];

const postUrl = (slug: string) => `https://news.example/posts/${slug}`;

function rss(entries: Entry[]): string {
  const items = entries
    .map(
      (e) =>
        `<item><title>${e.title}</title><link>${postUrl(e.slug)}</link><pubDate>${e.pubDate}</pubDate>${
          e.image ? `<media:thumbnail url="${e.image}"/>` : ""
        }</item>`,
    )
    .join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>Animals</title>${items}</channel></rss>`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A request that never answers fails the test in 2s instead of its 10s timeout.
function within<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    sleep(2000).then(() => {
      throw new Error("no answer within 2s");
    }),
  ]);
}

// Polls for at most ~2s so a broken implementation fails instead of hanging.
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await sleep(10);
  }
  throw new Error("condition not reached");
}

type ListedItem = { id: string; title: string | null; readAt: string | null };
type LoadResultBody = {
  objects: number;
  inserted: number;
  linked: number;
  rejected: number;
  stoppedAt: { key: string; error: string } | null;
};
type IngestBody = {
  polled: number;
  inserted: number;
  failed: number;
  outcomes: { id: string; status: string; seen: number; written: number; error?: string }[];
  stoppedAt: { key: string; error: string } | null;
};
type DoctorStorage = { at: string } & LoadResultBody;

describeIfDb("ingest through the collector and the loader", () => {
  let handle: ReturnType<typeof createDatabase>;
  let services: {
    embeddings: ReturnType<typeof createEmbeddingService>;
    interest: ReturnType<typeof createInterestService>;
    clustering: ReturnType<typeof createClusteringService>;
    enrichment: ReturnType<typeof createEnrichmentService>;
  };
  let config: ReturnType<typeof loadConfig>;
  let dir: string;
  let storage: Storage;
  let app: ReturnType<typeof createApi>;
  let collector: ReturnType<typeof createIngestion>["collector"];
  let loads: ReturnType<typeof createIngestion>["loads"];
  let subscriptions: ReturnType<typeof createIngestion>["subscriptions"];
  let itemStates: ReturnType<typeof createIngestion>["itemStates"];
  /** Every URL the fake fetcher was asked for, in order. */
  let fetched: string[];
  /** The HTML at PAGE. */
  let page: string;
  /** While set, every fetch waits for it before answering. */
  let hold: Promise<void> | null;

  const fetcher: Fetcher = async (url) => {
    fetched.push(String(url));
    if (hold) await hold;
    if (String(url) === BROKEN_FEED) return new Response("down", { status: 500 });
    if (String(url) === PAGE) {
      return new Response(page, { headers: { "content-type": "text/html" } });
    }
    return new Response(rss(ENTRIES), {
      status: 200,
      headers: { "content-type": "application/rss+xml" },
    });
  };

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 4 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);

    config = loadConfig({
      DATABASE_URL: DATABASE_URL as string,
      FETCH_ALLOW_PRIVATE_TARGETS: "true",
    });
    const embeddings = createEmbeddingService({
      sql: handle.sql,
      config,
      derived: derivedForTest(handle.sql),
    });
    await embeddings.start();
    const interest = createInterestService({ sql: handle.sql, config, embeddings });
    await interest.start();
    const clustering = createClusteringService({ sql: handle.sql, config, embeddings });
    const enrichment = createEnrichmentService({
      derived: derivedForTest(handle.sql),
      sql: handle.sql,
      config,
      interest,
      provider: null,
    });
    services = { embeddings, interest, clustering, enrichment };
  });

  beforeEach(async () => {
    await handle.sql`
      TRUNCATE items, item_state, sources, loaded_objects, tags, tag_decisions CASCADE
    `;
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-ingest-run-"));
    storage = fileStorage(dir);
    fetched = [];
    hold = null;

    app = build();
  });

  // flushIntervalMs 0 makes every tick flush what an earlier tick left
  // pending, which is what the scheduler does every five minutes.
  function build(flushIntervalMs?: number, over: Partial<typeof config> = {}) {
    const ingestion = createIngestion({
      sql: handle.sql,
      storage,
      fetcher,
      config: { ...config, DEGRADE_AFTER_FAILURES: 3, SPOOL_DIR: join(dir, ".spool") },
      log: () => {},
      flushIntervalMs,
    });
    collector = ingestion.collector;
    loads = ingestion.loads;
    subscriptions = ingestion.subscriptions;
    itemStates = ingestion.itemStates;
    return createApi({
      db: handle.db,
      sql: handle.sql,
      config: { ...config, ...over },
      ...services,
      subscriptions: ingestion.subscriptions,
      itemStates: ingestion.itemStates,
      tagging: ingestion.tagging,
      collector: ingestion.collector,
      loads: ingestion.loads,
      preview: ingestion.preview,
    });
  }

  afterEach(async () => {
    hold = null;
    await rm(dir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await handle?.close();
  });

  const get = async (path: string) => app.fetch(new Request(`http://test${path}`));
  const post = (path: string, body?: unknown) => send("POST", path, body);
  const send = async (method: string, path: string, body?: unknown) =>
    app.fetch(
      new Request(`http://test${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
    );

  async function json<T>(response: Response): Promise<T> {
    return (await response.json()) as T;
  }

  async function subscribe(url: string): Promise<string> {
    const response = await post("/sources", { url });
    expect(response.status).toBe(201);
    return (await json<{ source: { id: string } }>(response)).source.id;
  }

  async function ingest(query = "?all=true"): Promise<IngestBody> {
    const response = await post(`/ingest/run${query}`);
    expect(response.status).toBe(200);
    return json<IngestBody>(response);
  }

  async function listed(): Promise<ListedItem[]> {
    const body = await json<{ items: ListedItem[] }>(await get("/items?unread=false&limit=50"));
    return body.items.map(({ id, title, readAt }) => ({ id, title, readAt }));
  }

  /** Every mark on every item. */
  async function marked() {
    return [
      ...(await handle.sql`
        SELECT item_id, read_at, starred_at, skipped_at, updated_at FROM item_state ORDER BY item_id
      `),
    ];
  }

  async function count(table: "items" | "item_sources" | "loaded_objects"): Promise<number> {
    const [row] = await handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${handle.sql(table)}
    `;
    return (row as { n: number }).n;
  }

  describe("POST /ingest/run", () => {
    test("all=true fetches the feed, reports the loader's insert count, and the items are listed", async () => {
      const sourceId = await subscribe(FEED);

      const body = await ingest("?all=true");

      expect(body).toEqual({
        polled: 1,
        inserted: 3,
        failed: 0,
        outcomes: [{ id: sourceId, status: "fetched", seen: 3, written: 3 }],
        stoppedAt: null,
      });
      expect((await listed()).map((item) => item.title)).toEqual([
        "Ferrets of the Andes",
        "Numbat migration",
        "Okapi sighting",
      ]);
    });

    test("the picture an entry names is on the listing, the article and after a rebuild", async () => {
      await subscribe(FEED);
      await ingest();
      const images = async () => {
        const { items } = await json<{ items: { id: string; imageUrl: string | null }[] }>(
          await get("/items?unread=false"),
        );
        return items.map((item) => item.imageUrl);
      };
      const expected = ["http://127.0.0.1/ferret.jpg", null, null];
      expect(await images()).toEqual(expected);

      const [first] = await listed();
      const { item } = await json<{ item: { imageUrl: string | null } }>(
        await get(`/items/${first?.id}`),
      );
      expect(item.imageUrl).toBe("http://127.0.0.1/ferret.jpg");

      await handle.sql`TRUNCATE items, sources, loaded_objects CASCADE`;
      await post("/rebuild");
      expect(await images()).toEqual(expected);
    });

    test("inserted includes the items a flush inside the tick loaded, not only the request's own flush", async () => {
      app = build(0);
      const sourceId = await subscribe(FEED);
      // A scheduler tick buffers the feed; nothing is written yet.
      await collector.tick([
        {
          id: sourceId,
          kind: "feed",
          url: FEED,
          config: {},
          fetchIntervalSeconds: 3600,
          status: "active",
        },
      ]);
      expect(await listed()).toEqual([]);

      const body = await ingest("?all=true");

      expect(body.inserted).toBe(3);
      expect((await listed()).length).toBe(3);
    });

    test("a scheduler tick and flush load into PostgreSQL without any API call", async () => {
      app = build();
      const sourceId = await subscribe(FEED);

      await collector.tick([
        {
          id: sourceId,
          kind: "feed",
          url: FEED,
          config: {},
          fetchIntervalSeconds: 3600,
          status: "active",
        },
      ]);
      await collector.flush();
      await loads.settled();

      expect((await listed()).length).toBe(3);
    });

    test("a load that is slow holds up neither the flush that queued it nor the next tick", async () => {
      const real = storage;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      storage = {
        ...real,
        list: async (prefix) => {
          if (prefix === "items/") await gate;
          return real.list(prefix);
        },
      };
      app = build();
      const sourceId = await subscribe(FEED);
      const sub = {
        id: sourceId,
        kind: "feed" as const,
        url: FEED,
        config: {},
        fetchIntervalSeconds: 3600,
        status: "active" as const,
      };

      try {
        await within(collector.tick([sub]));
        // The load this flush queues waits on the gate; the flush does not.
        await within(collector.flush());
        const second = await within(collector.tick([sub], { force: true }));

        expect(second.busy).toBe(false);
        expect(await listed()).toEqual([]);
      } finally {
        release();
      }
      await loads.settled();
      expect((await listed()).length).toBe(3);
    });

    test("reports where the load stopped, and fetch keeps working", async () => {
      await subscribe(FEED);
      await storage.put("items/dt=2000-01-01/20000101T000000Z-00000000.parquet", "not parquet");

      const body = await ingest("?all=true");

      expect(body.stoppedAt?.key).toBe("items/dt=2000-01-01/20000101T000000Z-00000000.parquet");
      expect(body.stoppedAt?.error).toContain("cannot read object");
      expect(body.polled).toBe(1);
    });

    test("when the load a flush queued throws, the request loads again and reports the items", async () => {
      const real = storage;
      let failNextList = true;
      storage = {
        ...real,
        list: async (prefix) => {
          if (prefix === "items/" && failNextList) {
            failNextList = false;
            throw new Error("listing failed once");
          }
          return real.list(prefix);
        },
      };
      app = build();
      await subscribe(FEED);

      const body = await ingest("?all=true");

      expect(failNextList).toBe(false);
      expect(body.inserted).toBe(3);
      expect((await listed()).length).toBe(3);
    });

    test("a rebuild already running when the request starts is not counted as its inserts", async () => {
      await subscribe(FEED);
      await ingest("?all=true");
      await handle.sql`DELETE FROM items`;
      await handle.sql`TRUNCATE loaded_objects`;

      const rebuilding = post("/rebuild");
      const body = await ingest("");
      const rebuilt = await json<LoadResultBody>(await rebuilding);

      expect(rebuilt.inserted).toBe(3);
      expect(body.inserted).toBe(0);
    });

    test("with nothing due it still loads an object left pending in storage", async () => {
      await subscribe(FEED);
      await ingest("?all=true");
      // The object is in storage but PostgreSQL no longer has it applied.
      await handle.sql`DELETE FROM items`;
      await handle.sql`TRUNCATE loaded_objects`;

      const body = await ingest("");

      expect(body.polled).toBe(0);
      expect(body.inserted).toBe(3);
      expect((await listed()).length).toBe(3);
    });

    test("PostgreSQL gets its items from the Parquet object the loader applied, not from the fetch", async () => {
      await subscribe(FEED);
      await ingest("?all=true");

      expect(await storage.list("items/")).toHaveLength(1);
      expect(await storage.list("_runs/")).toHaveLength(1);
      expect(await storage.list("_state/")).toEqual(["_state/collector.json"]);
      expect(await count("loaded_objects")).toBe(1);
      expect(await count("items")).toBe(3);
      expect(await count("item_sources")).toBe(3);
    });

    test("inserted counts the items new to PostgreSQL, not the items the feed carried", async () => {
      await subscribe(FEED);
      // alpha is already stored under another title, as after the switch from
      // direct ingest to storage.
      await handle.sql`
        INSERT INTO items (id, url, canonical_url, title, published_at, search_text)
        VALUES (${sha256(postUrl("alpha"))}, ${postUrl("alpha")}, ${postUrl("alpha")},
                'Stored before the switch', '2026-11-07T09:00:00Z', 'Stored before the switch')
      `;

      const body = await ingest("?all=true");

      expect(body.inserted).toBe(2);
      expect(body.outcomes[0]?.written).toBe(3);
      const titles = (await listed()).map((item) => item.title);
      expect(titles).toEqual(["Stored before the switch", "Numbat migration", "Okapi sighting"]);
    });

    test("without all=true a subscription with no saved state is fetched, and one fetched a moment ago is not", async () => {
      await subscribe(FEED);

      const first = await ingest("");
      expect(first.polled).toBe(1);
      expect(first.inserted).toBe(3);
      expect(first.outcomes[0]?.written).toBe(3);
      expect(fetched).toEqual([FEED]);

      const second = await ingest("");
      expect(second).toEqual({ polled: 0, inserted: 0, failed: 0, outcomes: [], stoppedAt: null });
      expect(fetched).toEqual([FEED]);
    });

    test("all=true fetches a subscription that is not due, and an unchanged feed inserts nothing", async () => {
      await subscribe(FEED);
      await ingest("");
      expect(fetched).toHaveLength(1);

      const forced = await ingest("?all=true");

      expect(fetched).toEqual([FEED, FEED]);
      expect(forced.polled).toBe(1);
      expect(forced.inserted).toBe(0);
      expect(forced.outcomes[0]?.written).toBe(0);
      expect(await count("items")).toBe(3);
    });

    test("a failing feed counts as failed and does not stop the one beside it", async () => {
      const okId = await subscribe(FEED);
      const brokenId = await subscribe(BROKEN_FEED);

      const body = await ingest("?all=true");

      expect(body.polled).toBe(2);
      expect(body.failed).toBe(1);
      expect(body.inserted).toBe(3);
      const byId = new Map(body.outcomes.map((outcome) => [outcome.id, outcome]));
      expect(byId.get(okId)?.status).toBe("fetched");
      expect(byId.get(brokenId)).toMatchObject({ status: "failed", error: "HTTP 500" });
    });

    test("the sources row takes the collector's fetch state through the loader", async () => {
      const sourceId = await subscribe(FEED);
      const before = Date.now();

      await ingest("?all=true");

      const [row] = await handle.sql<
        { last_success_at: Date | null; next_fetch_at: Date; consecutive_failures: number }[]
      >`SELECT last_success_at, next_fetch_at, consecutive_failures FROM sources WHERE id = ${sourceId}`;
      expect(row?.last_success_at).not.toBeNull();
      expect(new Date(String(row?.last_success_at)).getTime()).toBeGreaterThanOrEqual(
        before - 1000,
      );
      // The default interval is 3600 s with at most 10% jitter.
      const nextInMs = new Date(String(row?.next_fetch_at)).getTime() - before;
      expect(nextInMs).toBeGreaterThan(3_000_000);
      expect(nextInMs).toBeLessThan(4_000_000);
      expect(row?.consecutive_failures).toBe(0);
      // The row is derived: the collector's own copy is what the loader read.
      expect(await storage.get("_state/collector.json")).not.toBeNull();
    });

    test("a request made while a tick is in flight is refused with 409 and fetches nothing", async () => {
      await subscribe(FEED);
      let open: () => void = () => {};
      hold = new Promise<void>((resolve) => {
        open = resolve;
      });
      try {
        const running = post("/ingest/run?all=true");
        await until(() => fetched.length === 1);

        for (const query of ["?all=true", ""]) {
          const refused = await within(post(`/ingest/run${query}`));
          expect(refused.status).toBe(409);
          expect(await json<unknown>(refused)).toEqual({ error: "a fetch is already running" });
        }
        expect(fetched).toEqual([FEED]);

        open();
        const done = await running;
        expect(done.status).toBe(200);
        expect((await json<IngestBody>(done)).inserted).toBe(3);
      } finally {
        open();
      }

      const after = await post("/ingest/run?all=true");
      expect(after.status).toBe(200);
    });
  });

  describe("with the collector running elsewhere", () => {
    test("a load picks up what it wrote, for a subscription made here", async () => {
      app = build(undefined, { COLLECTOR_ENABLED: false });
      const id = await subscribe(FEED);

      const { results } = await collectOnce({
        storage,
        fetcher,
        config: collectorConfigSchema.parse({}),
      });
      expect(results).toMatchObject([{ id, status: "fetched", written: 3 }]);
      expect(await listed()).toEqual([]);

      await loads.load();
      expect(await listed()).toHaveLength(3);
      const { sources } = await json<{ sources: { lastSuccessAt: string | null }[] }>(
        await get("/sources"),
      );
      expect(sources[0]?.lastSuccessAt).not.toBeNull();
    });

    test("POST /ingest/run is refused and touches nothing the collector owns", async () => {
      app = build(undefined, { COLLECTOR_ENABLED: false });
      await subscribe(FEED);

      const response = await post("/ingest/run?all=true");

      expect(response.status).toBe(409);
      expect((await json<{ error: string }>(response)).error).toContain("tsuzuri collect");
      expect(fetched).toEqual([]);
      expect(await storage.list("_state/")).toEqual([]);
    });
  });

  describe("POST /rebuild", () => {
    test("with nothing in storage it applies nothing", async () => {
      const response = await post("/rebuild");
      expect(response.status).toBe(200);
      expect(await json<LoadResultBody>(response)).toEqual({
        objects: 0,
        inserted: 0,
        linked: 0,
        rejected: 0,
        stoppedAt: null,
      });
    });

    test("re-applying objects PostgreSQL already holds inserts and links nothing", async () => {
      await subscribe(FEED);
      await ingest("?all=true");

      const response = await post("/rebuild");

      expect(await json<LoadResultBody>(response)).toEqual({
        objects: 1,
        inserted: 0,
        linked: 0,
        rejected: 0,
        stoppedAt: null,
      });
      expect(await count("items")).toBe(3);
    });

    test("it does not delete an item that storage does not hold", async () => {
      await subscribe(FEED);
      await ingest("?all=true");
      await handle.sql`
        INSERT INTO items (id, url, canonical_url, title, published_at, search_text)
        VALUES (${sha256(postUrl("orphan"))}, ${postUrl("orphan")}, ${postUrl("orphan")},
                'Only in PostgreSQL', now(), 'Only in PostgreSQL')
      `;

      const response = await post("/rebuild");

      expect(response.status).toBe(200);
      expect(await count("items")).toBe(4);
    });

    test("brings back what was read, starred and skipped, together with the items", async () => {
      await subscribe(FEED);
      await ingest("?all=true");
      const [alpha, beta, gamma] = await listed();
      for (const [item, change] of [
        [alpha, { read: true }],
        [beta, { read: true, starred: true }],
        [beta, { read: false }],
        [gamma, { skipped: true }],
      ] as const) {
        expect((await post(`/items/${item?.id}/state`, change)).status).toBe(200);
      }
      const statesBefore = await marked();
      const itemsBefore = await listed();
      expect(itemsBefore.map((item) => item.readAt !== null)).toEqual([true, false, false]);
      expect(statesBefore).toHaveLength(3);
      // Part of it in storage, part of it still waiting on local disk.
      await itemStates.flush();
      await post(`/items/${gamma?.id}/state`, { starred: true });
      const expected = await marked();
      expect(expected).not.toEqual(statesBefore);

      await handle.sql`TRUNCATE items, item_state, loaded_objects CASCADE`;
      expect(await listed()).toEqual([]);

      const response = await post("/rebuild");

      expect(response.status).toBe(200);
      expect(await json<LoadResultBody>(response)).toEqual({
        objects: 1,
        inserted: 3,
        linked: 3,
        rejected: 0,
        stoppedAt: null,
      });
      expect(await marked()).toEqual(expected);
      expect(await listed()).toEqual(itemsBefore);
    });

    test("an item the load did not get to is shown as read once it is there", async () => {
      await subscribe(FEED);
      await ingest("?all=true");
      const [alpha] = await listed();
      await post(`/items/${alpha?.id}/state`, { read: true });
      const itemsBefore = await listed();
      await handle.sql`TRUNCATE items, item_state, loaded_objects CASCADE`;
      const stuck = "items/dt=2000-01-01/20000101T000000Z-00000000.parquet";
      await storage.put(stuck, "not parquet");
      expect((await json<LoadResultBody>(await post("/rebuild"))).stoppedAt?.key).toBe(stuck);
      expect(await listed()).toEqual([]);

      await rm(join(dir, stuck));
      await loads.load();

      expect(await listed()).toEqual(itemsBefore);
    });

    test("when what was read cannot be read back, it fails and changes nothing", async () => {
      await subscribe(FEED);
      await ingest("?all=true");
      const [alpha] = await listed();
      await post(`/items/${alpha?.id}/state`, { read: true });
      const itemsBefore = await listed();
      await storage.put("events/dt=2026-11-20/x-item-state.parquet", "not parquet");

      const response = await post("/rebuild");

      expect(response.status).toBe(500);
      expect((await json<{ error: string }>(response)).error).toContain("x-item-state.parquet");
      expect(await listed()).toEqual(itemsBefore);
    });

    test("a mark the local disk does not take is a 503 in JSON, and is not shown", async () => {
      await subscribe(FEED);
      await ingest("?all=true");
      const [alpha] = await listed();
      await rm(join(dir, ".spool"), { recursive: true });
      await writeFile(join(dir, ".spool"), "in the way");

      const response = await post(`/items/${alpha?.id}/state`, { read: true });

      expect(response.status).toBe(503);
      expect((await json<{ error: string }>(response)).error).toContain(".spool");
      expect((await listed())[0]?.readAt).toBeNull();
    });

    test("it brings the sources fetch state back from _state/collector.json", async () => {
      const sourceId = await subscribe(FEED);
      await ingest("?all=true");
      await handle.sql`
        UPDATE sources SET last_success_at = NULL, consecutive_failures = 7 WHERE id = ${sourceId}
      `;

      await post("/rebuild");

      const [row] = await handle.sql<
        { last_success_at: Date | null; consecutive_failures: number }[]
      >`
        SELECT last_success_at, consecutive_failures FROM sources WHERE id = ${sourceId}
      `;
      expect(row?.last_success_at).not.toBeNull();
      expect(row?.consecutive_failures).toBe(0);
    });

    test("an object that cannot be read stops the run and is named in stoppedAt", async () => {
      const stuck = "items/dt=2000-01-01/20000101T000000Z-00000000.parquet";
      await storage.put(stuck, "this is not parquet");

      const response = await post("/rebuild");

      expect(response.status).toBe(200);
      const body = await json<LoadResultBody>(response);
      expect(body.objects).toBe(0);
      expect(body.stoppedAt?.key).toBe(stuck);
      expect(body.stoppedAt?.error).toMatch(/^cannot read object: /);
    });
  });

  describe("subscriptions", () => {
    const OTHER_FEED = "http://127.0.0.1/feeds/other.xml";

    /** A subscription as a client sees it, without what only the clock decides. */
    async function sourcesShown() {
      const body = await json<{ sources: Record<string, unknown>[] }>(await get("/sources"));
      return body.sources.map(({ updatedAt, ...rest }) => rest);
    }

    const opml = `<opml><body>
        <outline text="Animals">
          <outline text="Zoo" xmlUrl="${FEED}"/>
          <outline text="Wild"><outline text="Other" xmlUrl="${OTHER_FEED}"/></outline>
        </outline>
        <outline text="Daily"><outline text="Zoo" xmlUrl="${FEED}"/></outline>
      </body></opml>`;
    const importOpml = (xml: string) =>
      app.fetch(new Request("http://test/sources/import-opml", { method: "POST", body: xml }));

    test("the rebuild check: drop what is derived, rebuild, and nothing changed", async () => {
      // Everything a person can do to a subscription, through the API.
      const imported = await json<Record<string, unknown>>(await importOpml(opml));
      expect(imported).toMatchObject({ imported: 2, skipped: 0, relabelled: 0 });
      const leaving = await subscribe(BROKEN_FEED);
      await ingest("?all=true");
      expect((await send("DELETE", `/sources/${leaving}`)).status).toBe(200);
      const [, other] = (await sourcesShown()).toSorted((a, b) =>
        String(a.url) < String(b.url) ? -1 : 1,
      );
      const patched = await send("PATCH", `/sources/${other?.id}`, {
        disabled: true,
        labels: { add: ["Later"], remove: ["Wild"] },
      });
      expect(patched.status).toBe(200);
      const items = await listed();
      await post(`/items/${items[0]?.id}/state`, { read: true });
      await post(`/items/${items[1]?.id}/state`, { starred: true });
      const everything = { list: { show: "all" }, until: "2100-01-01T00:00:00Z" };
      const tagged = await post("/items/tags", { target: everything, add: [{ name: "Zoo" }] });
      expect(tagged.status).toBe(200);
      const tags = async () => (await get("/tags")).json();
      const tagsBefore = await tags();

      const sourcesBefore = await sourcesShown();
      const itemsBefore = await listed();
      const marksBefore = await marked();
      const links = async () => [
        ...(await handle.sql`
          SELECT item_id, source_id, first_seen_at FROM item_sources ORDER BY 1, 2
        `),
      ];
      const linksBefore = await links();
      expect(sourcesBefore.map((source) => [source.status, source.labels])).toEqual(
        expect.arrayContaining([
          ["active", ["Animals", "Daily"]],
          ["disabled", ["Animals", "Later"]],
        ]),
      );
      expect(linksBefore).toHaveLength(6);

      await handle.sql`
        TRUNCATE items, item_state, sources, loaded_objects, tags, tag_decisions CASCADE
      `;
      expect(await sourcesShown()).toEqual([]);
      expect(await count("item_sources")).toBe(0);

      const response = await post("/rebuild");

      expect(response.status).toBe(200);
      expect(await json<LoadResultBody>(response)).toMatchObject({ linked: 6, stoppedAt: null });
      expect(await sourcesShown()).toEqual(sourcesBefore);
      expect(await listed()).toEqual(itemsBefore);
      expect(await marked()).toEqual(marksBefore);
      expect(await tags()).toEqual(tagsBefore);
      expect(await links()).toEqual(linksBefore);
    });

    test("a new daemon on an empty database shows the same reader without a rebuild", async () => {
      await importOpml(opml);
      await ingest("?all=true");
      await post(`/items/${(await listed())[0]?.id}/state`, { read: true });
      const sourcesBefore = await sourcesShown();
      const itemsBefore = await listed();
      expect(itemsBefore[0]?.readAt).not.toBeNull();

      await handle.sql`TRUNCATE items, item_state, sources, loaded_objects CASCADE`;
      app = build();
      await loads.load();

      expect(await sourcesShown()).toEqual(sourcesBefore);
      expect(await listed()).toEqual(itemsBefore);
    });

    test("a disabled subscription is not fetched, not even by all=true, until it is enabled", async () => {
      const id = await subscribe(FEED);
      await send("PATCH", `/sources/${id}`, { disabled: true });
      expect((await ingest("?all=true")).polled).toBe(0);
      expect(fetched).toEqual([]);

      // The rebuilt daemon has to know it too.
      await handle.sql`DELETE FROM sources`;
      app = build();
      await post("/rebuild");
      expect((await ingest("?all=true")).polled).toBe(0);
      expect((await sourcesShown())[0]?.status).toBe("disabled");

      const enabled = await send("PATCH", `/sources/${id}`, { disabled: false });
      expect(await json<unknown>(enabled)).toMatchObject({ source: { id, status: "active" } });
      expect((await ingest("")).polled).toBe(1);
    });

    test("disabling keeps the items a subscription delivered", async () => {
      const id = await subscribe(FEED);
      await ingest("?all=true");
      await send("PATCH", `/sources/${id}`, { disabled: true });
      expect(await listed()).toHaveLength(3);
    });

    test("subscribing takes labels, in their stored form", async () => {
      const response = await post("/sources", { url: FEED, labels: [" b ", "a", "b"] });
      expect(await json<unknown>(response)).toMatchObject({ source: { labels: ["a", "b"] } });
    });

    test("importing the same file again loses no label and takes none away", async () => {
      await importOpml(opml);
      const zoo = (await sourcesShown()).find((source) => source.url === FEED);
      await send("PATCH", `/sources/${zoo?.id}`, { labels: { add: ["Mine"] } });

      const again = await json<unknown>(await importOpml(opml));

      expect(again).toEqual({
        imported: 0,
        skipped: 2,
        relabelled: 0,
        rejected: [],
        sources: [],
      });
      expect((await sourcesShown()).find((source) => source.url === FEED)?.labels).toEqual([
        "Animals",
        "Daily",
        "Mine",
      ]);
    });

    test("an export imported into an empty installation gives the same labels", async () => {
      await importOpml(opml);
      const labelsOf = async () =>
        (await sourcesShown())
          .map((source) => [source.url, source.title, source.labels])
          .toSorted((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
      const before = await labelsOf();
      const exported = await get("/sources/export-opml");
      expect(exported.headers.get("content-type")).toContain("text/x-opml");
      const xml = await exported.text();

      await handle.sql`TRUNCATE sources CASCADE`;
      const elsewhere = await mkdtemp(join(tmpdir(), "tsuzuri-ingest-run-"));
      try {
        storage = fileStorage(elsewhere);
        app = build();
        await importOpml(xml);
        expect(await labelsOf()).toEqual(before);
      } finally {
        await rm(elsewhere, { recursive: true, force: true });
      }
    });

    for (const [name, body] of [
      ["no body", undefined],
      ["an empty change", {}],
      ["a field that does not exist", { disable: true }],
      ["labels as a list", { labels: ["a"] }],
      ["no label named", { labels: { add: [] } }],
      ["a blank label", { labels: { add: ["  "] } }],
      ["a label that cannot be stored", { labels: { add: ["a\u0000"] } }],
      ["half a character in a label", { labels: { add: ["\ud800"] } }],
      ["disabled as a string", { disabled: "true" }],
      ["a rule for a field there is not", { config: { fields: { titel: "x" } } }],
      ["a rule that is not XPath", { config: { fields: { title: "a[" } } }],
      ["a rule that cannot be stored", { config: { fields: { author: { template: "\u0000" } } } }],
    ] as const) {
      test(`PATCH with ${name} is a 400 and records nothing`, async () => {
        const id = await subscribe(FEED);
        expect((await send("PATCH", `/sources/${id}`, body)).status).toBe(400);
        expect(await storage.list("events/")).toHaveLength(1);
      });
    }

    test("POST with what cannot be stored is a 400, and so is a file that is not OPML", async () => {
      for (const body of [
        { url: FEED, title: "a\u0000b" },
        { url: FEED, fetchIntervalSeconds: 3_000_000_000 },
        { url: FEED, labels: [" "] },
        { url: `${FEED}?${"x".repeat(3000)}` },
        { url: `${FEED}?\ud800` },
        { url: FEED, config: { fields: { title: "a[" } } },
        { url: FEED, config: [] },
        { url: FEED, kind: "plugin", config: { a: 1 } },
      ]) {
        expect((await post("/sources", body)).status).toBe(400);
      }
      const broken = new Request("http://test/sources", { method: "POST", body: "{" });
      expect((await app.fetch(broken)).status).toBe(400);
      const deep = `<opml><body>${"<outline>".repeat(200)}</body></opml>`;
      expect((await importOpml(deep)).status).toBe(400);
      expect(await storage.list("events/")).toEqual([]);
    });

    test("an unusable address in an OPML file is left out and named, the rest goes in", async () => {
      const long = `${FEED}?${"x".repeat(3000)}`;
      const response = await importOpml(`<opml><body>
        <outline text="A" xmlUrl="${FEED}"/>
        <outline text="B" xmlUrl="not a url"/>
        <outline text="C" xmlUrl="${long}"/>
      </body></opml>`);
      expect(await json<unknown>(response)).toMatchObject({
        imported: 1,
        rejected: ["not a url", long],
      });
      expect((await sourcesShown()).map((source) => source.url)).toEqual([FEED]);
    });

    test("so is an address no fetch would accept, and a name that cannot be stored", async () => {
      // Not resolvable, which is no reason to leave a feed out.
      const gone = "https://gone.invalid/feed.xml";
      const response = await importOpml(`<opml><body>
        <outline text="A" xmlUrl="${gone}"/>
        <outline text="B" xmlUrl="ftp://example.com/feed.xml"/>
        <outline text="C" xmlUrl="http://169.254.169.254/feed.xml"/>
        <outline text="D\u0000" xmlUrl="https://d.example/feed.xml"/>
        <outline text="E" htmlUrl="https://e.example/\u0000" xmlUrl="https://e.example/feed.xml"/>
        <outline text="Folder\u0000"><outline text="F" xmlUrl="https://f.example/feed.xml"/></outline>
      </body></opml>`);
      expect(response.status).toBe(200);
      expect(await json<unknown>(response)).toMatchObject({
        imported: 1,
        rejected: [
          "ftp://example.com/feed.xml",
          "http://169.254.169.254/feed.xml",
          "https://d.example/feed.xml",
          "https://e.example/feed.xml",
          "https://f.example/feed.xml",
        ],
      });
      expect((await sourcesShown()).map((source) => source.url)).toEqual([gone]);
    });

    test("an id is accepted in upper case, as PostgreSQL does", async () => {
      const id = (await subscribe(FEED)).toUpperCase();
      expect((await send("PATCH", `/sources/${id}`, { disabled: true })).status).toBe(200);
      expect((await send("DELETE", `/sources/${id}`)).status).toBe(200);
    });

    test("PATCH and DELETE of something not subscribed to are 404", async () => {
      for (const id of ["not-a-uuid", "11111111-1111-4111-8111-111111111111"]) {
        expect((await send("PATCH", `/sources/${id}`, { disabled: true })).status).toBe(404);
        expect((await send("DELETE", `/sources/${id}`)).status).toBe(404);
      }
    });

    test("a subscription removed while its change is answered is a 404, not an empty body", async () => {
      const id = await subscribe(FEED);
      const { subscribe: add, update } = subscriptions;
      const removed = async <T>(change: Promise<T>): Promise<T> => {
        const result = await change;
        const [live] = await subscriptions.list();
        await subscriptions.unsubscribe(live?.id as string);
        return result;
      };
      subscriptions.update = (...args) => removed(update(...args));
      subscriptions.subscribe = (...args) => removed(add(...args));

      expect((await send("PATCH", `/sources/${id}`, { disabled: true })).status).toBe(404);
      expect((await post("/sources", { url: FEED })).status).toBe(404);
    });

    test("a change storage does not take is a 503 in JSON, and is not made", async () => {
      const real = storage;
      storage = {
        ...real,
        put: async (key, data) => {
          if (key.startsWith("events/")) throw new Error("storage is down");
          return real.put(key, data);
        },
      };
      app = build();
      const response = await post("/sources", { url: FEED });
      expect(response.status).toBe(503);
      expect(await json<{ error: string }>(response)).toEqual({
        error: expect.stringContaining("storage is down"),
      });
      expect(await sourcesShown()).toEqual([]);
      expect(await subscriptions.list()).toEqual([]);
    });

    test("so is one made while storage cannot be read", async () => {
      storage = { ...storage, list: () => Promise.reject(new Error("storage is down")) };
      app = build();
      expect((await post("/sources", { url: FEED })).status).toBe(503);
      expect((await get("/sources/export-opml")).status).toBe(503);
    });
  });

  describe("a subscription with a rule", () => {
    const shorter = (pattern: string) => ({
      fields: { title: { replace: [{ pattern, with: "" }] } },
    });
    const titles = async () => (await listed()).map((item) => item.title);

    test("its articles are what the rule makes of them, and a rebuild keeps the rule", async () => {
      const response = await post("/sources", { url: FEED, config: shorter(" (of|mig|si).*$") });
      expect(response.status).toBe(201);
      await ingest();
      const expected = ["Ferrets", "Numbat", "Okapi"];
      expect(await titles()).toEqual(expected);

      const sourcesBefore = await json<{ sources: { config: unknown }[] }>(await get("/sources"));
      expect(sourcesBefore.sources[0]?.config).toEqual(shorter(" (of|mig|si).*$"));
      await handle.sql`TRUNCATE items, sources, loaded_objects CASCADE`;
      app = build();
      await post("/rebuild");
      expect(await titles()).toEqual(expected);
      const { sources } = await json<{ sources: { config: unknown }[] }>(await get("/sources"));
      expect(sources[0]?.config).toEqual(sourcesBefore.sources[0]?.config);
    });

    test("a page without a feed is read the same way, and one that changed keeps its articles", async () => {
      page = `<ul>${["a", "b"].map((n) => `<li><a href="${n}">Item ${n}</a><img src="${n}.png">`).join("")}</ul>`;
      const config = {
        rows: { type: "xpath", each: "//li" },
        fields: { url: "a", title: "a", image: "img" },
      };
      expect((await post("/sources", { url: PAGE, kind: "rule", config })).status).toBe(201);
      await ingest();
      const shown = async () => {
        const { items } = await json<{
          items: { url: string; title: string; imageUrl: string }[];
        }>(await get("/items?unread=false"));
        return items.map((item) => [item.url, item.title, item.imageUrl]).sort();
      };
      const expected = [
        [`${PAGE}a`, "Item a", `${PAGE}a.png`],
        [`${PAGE}b`, "Item b", `${PAGE}b.png`],
      ];
      expect(await shown()).toEqual(expected);

      page = "<title>New design</title><ol><li>moved</ol>".replaceAll("li", "dd");
      for (let i = 0; i < 3; i += 1) await ingest();
      const { sources } = await json<{ sources: Record<string, unknown>[] }>(await get("/sources"));
      expect(sources).toMatchObject([
        {
          kind: "rule",
          status: "degraded",
          lastError: 'rows.each (//li) found nothing on the page, whose title is "New design"',
        },
      ]);
      await handle.sql`TRUNCATE items, sources, loaded_objects CASCADE`;
      app = build();
      await post("/rebuild");
      expect(await shown()).toEqual(expected);
    });

    test("a rule given later is used at the next look, though the feed is not due and the same", async () => {
      const id = await subscribe(FEED);
      await ingest();
      expect((await ingest("")).polled).toBe(0);

      const patched = await send("PATCH", `/sources/${id}`, { config: { fields: { title: "x" } } });
      expect(patched.status).toBe(200);
      const body = await ingest("");
      expect(body.outcomes).toMatchObject([
        { id, status: "failed", error: "fields.title (x) found nothing in any of 3 rows" },
      ]);
      // What is stored stays.
      expect((await titles()).length).toBe(3);

      const events = await storage.list("events/");
      await send("PATCH", `/sources/${id}`, { config: { fields: { title: { from: "x" } } } });
      expect(await storage.list("events/")).toEqual(events);
      await send("PATCH", `/sources/${id}`, { config: {} });
      expect((await ingest("")).outcomes).toMatchObject([{ id, status: "fetched" }]);
    });
  });

  describe("POST /sources/preview", () => {
    test("answers with the articles a rule makes, and records nothing", async () => {
      const response = await post("/sources/preview", {
        url: FEED,
        config: { fields: { author: { template: "Zoo" } } },
      });
      expect(response.status).toBe(200);
      const { items } = previewResponseSchema.parse(await json<PreviewResponse>(response));
      expect(items[0]).toEqual({
        url: postUrl("alpha"),
        title: "Ferrets of the Andes",
        author: "Zoo",
        publishedAt: "2026-11-07T09:00:00.000Z",
        publishedAtEstimated: false,
        summary: null,
        imageUrl: "http://127.0.0.1/ferret.jpg",
        contentHtml: null,
      });
      expect(items).toHaveLength(3);
      expect(await storage.list("")).toEqual([]);
      expect(await count("items")).toBe(0);
    });

    test("a rule nested without an end is a 400 and no overflow", async () => {
      const config = `{"a":${"[".repeat(50_000)}${"]".repeat(50_000)}}`;
      const response = await app.request("/sources/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"url":"${FEED}","config":${config}}`,
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("nested too deep");
    });

    test("says what is wrong: with the request, with the rule, with the site", async () => {
      const answer = async (body: unknown) => {
        const response = await post("/sources/preview", body);
        return [response.status, (await json<{ error: unknown }>(response)).error];
      };
      expect((await answer({ url: "nonsense" }))[0]).toBe(400);
      expect(await answer({ url: "http://169.254.169.254/" })).toEqual([
        400,
        "refusing to fetch: 169.254.169.254 is not a permitted address",
      ]);
      expect(await answer({ url: FEED, config: { fields: { title: "a[" } } })).toEqual([
        400,
        expect.stringMatching(/fields\.title.*not XPath/),
      ]);
      expect(await answer({ url: BROKEN_FEED })).toEqual([422, "HTTP 500"]);
      expect(fetched).toEqual([BROKEN_FEED]);
    });

    test("a daemon that does not fetch does not fetch for this either", async () => {
      app = build(undefined, { COLLECTOR_ENABLED: false });
      expect((await post("/sources/preview", { url: FEED })).status).toBe(409);
      expect(fetched).toEqual([]);
    });
  });

  describe("GET /doctor storage", () => {
    async function doctorStorage(): Promise<DoctorStorage> {
      const response = await get("/doctor");
      expect(response.status).toBe(200);
      return (await json<{ storage: DoctorStorage }>(response)).storage;
    }

    test("is null before any loader run has finished", async () => {
      const response = await get("/doctor");
      const body = await json<{ storage: unknown }>(response);
      expect(body.storage).toBeNull();
      expect(doctorStorageSchema.parse(body.storage)).toBeNull();
    });

    test("reports the last loader run: when, how many objects, how many items", async () => {
      await subscribe(FEED);
      const startedAt = Date.now();
      await ingest("?all=true");

      const report = await doctorStorage();

      expect(report.objects).toBe(1);
      expect(report.inserted).toBe(3);
      expect(report.stoppedAt).toBeNull();
      const at = Date.parse(report.at);
      expect(at).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(at).toBeLessThanOrEqual(Date.now() + 1000);
    });

    test("shows the rebuild after an ingest, because it is the last run", async () => {
      await subscribe(FEED);
      await ingest("?all=true");
      expect((await doctorStorage()).inserted).toBe(3);

      await post("/rebuild");

      const report = await doctorStorage();
      expect(report.objects).toBe(1);
      expect(report.inserted).toBe(0);
    });

    test("shows the key a stuck run stopped at", async () => {
      const stuck = "items/dt=2000-01-01/20000101T000000Z-00000000.parquet";
      await storage.put(stuck, "this is not parquet");
      await subscribe(FEED);

      const body = await ingest("?all=true");
      // The stuck key sorts first, so the object this fetch wrote waits behind it.
      expect(body.polled).toBe(1);
      expect(body.inserted).toBe(0);

      const report = await doctorStorage();
      expect(report.objects).toBe(0);
      expect(report.stoppedAt?.key).toBe(stuck);
      expect(report.stoppedAt?.error).toMatch(/^cannot read object: /);
      expect(await count("items")).toBe(0);
    });
  });
});
