import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subscription, SubscriptionEvent } from "@tsuzuri/core";
import { appendSubscriptionEvents, fileStorage, readParquet, type Storage } from "@tsuzuri/store";

import { type CollectOnceOptions, collectOnce } from "./collect-once.ts";
import { collectorConfigSchema } from "./config.ts";
import type { Fetcher } from "./fetcher.ts";

/** One run of the collector with nothing but storage beside it. */

const USER = "00000000-0000-0000-0000-000000000001";
const config = collectorConfigSchema.parse({});

const subscription = (name: string, extra: Partial<Subscription> = {}): Subscription => ({
  id: `${name.repeat(8)}-0000-4000-8000-000000000000`,
  userId: USER,
  kind: "feed",
  url: `https://${name}.example/feed.xml`,
  config: {},
  title: null,
  siteUrl: null,
  fetchIntervalSeconds: 3600,
  disabled: false,
  labels: [],
  createdAt: new Date("2026-12-01T00:00:00Z"),
  ...extra,
});
const A = subscription("a");
const B = subscription("b");

const recorded = (minute: number, subscribed: Subscription): SubscriptionEvent => ({
  eventId: crypto.randomUUID(),
  at: new Date(Date.UTC(2026, 11, 1, 0, minute)),
  kind: "subscribe",
  subscription: subscribed,
});

describe("collectOnce", () => {
  let dir: string;
  let storage: Storage;
  let fetched: string[];

  const fetcher: Fetcher = async (url) => {
    fetched.push(url);
    if (url.includes("broken")) return new Response("down", { status: 500 });
    const { host } = new URL(url);
    return new Response(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><item><title>Post</title>
       <link>https://${host}/1</link><pubDate>Mon, 30 Nov 2026 00:00:00 GMT</pubDate></item></channel></rss>`,
      { headers: { "content-type": "application/rss+xml" } },
    );
  };
  const run = (extra: Partial<CollectOnceOptions> = {}) =>
    collectOnce({ storage, config, fetcher, ...extra });
  const items = async () => {
    const rows = [];
    for (const key of await storage.list("items/")) {
      rows.push(...(await readParquet((await storage.get(key)) as Uint8Array)));
    }
    return rows;
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-collect-once-"));
    storage = fileStorage(dir);
    fetched = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("fetches what storage says is subscribed to and writes the items before it returns", async () => {
    await appendSubscriptionEvents(storage, [recorded(0, A), recorded(1, B)]);

    const result = await run();

    expect(result).toEqual({
      subscriptions: 2,
      interrupted: false,
      results: [
        { id: A.id, status: "fetched", seen: 1, written: 1 },
        { id: B.id, status: "fetched", seen: 1, written: 1 },
      ],
    });
    expect((await items()).map((row) => [row.source_id, row.url])).toEqual([
      [A.id, "https://a.example/1"],
      [B.id, "https://b.example/1"],
    ]);
    expect(await storage.get("_state/collector.json")).not.toBeNull();
  });

  test("the next run fetches nothing until something is due, unless asked for all", async () => {
    await appendSubscriptionEvents(storage, [recorded(0, A)]);
    await run();

    expect(await run()).toEqual({ subscriptions: 1, results: [], interrupted: false });
    expect(fetched).toHaveLength(1);

    expect((await run({ all: true })).results).toHaveLength(1);
    expect(fetched).toHaveLength(2);
  });

  test("leaves out what was disabled or unsubscribed since", async () => {
    await appendSubscriptionEvents(storage, [recorded(0, A), recorded(0, B)]);
    await appendSubscriptionEvents(storage, [
      {
        ...recorded(1, { ...A, disabled: true }),
        kind: "update_subscription",
      } as SubscriptionEvent,
      {
        eventId: "gone",
        at: new Date(Date.UTC(2026, 11, 1, 0, 1)),
        kind: "unsubscribe",
        subscriptionId: B.id,
        userId: USER,
      },
    ]);
    expect(await run({ all: true })).toMatchObject({ subscriptions: 1, results: [] });
    expect(fetched).toEqual([]);
  });

  test("a feed that fails does not fail the run", async () => {
    await appendSubscriptionEvents(storage, [
      recorded(0, subscription("c", { url: "https://broken.example/feed.xml" })),
      recorded(1, A),
    ]);
    const { results } = await run();
    expect(results.map((entry) => entry.status)).toEqual(["fetched", "failed"]);
    expect(await items()).toHaveLength(1);
  });

  test("many feeds on one host all get their turn, however long the line", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title></channel></rss>`,
        ),
    });
    try {
      await appendSubscriptionEvents(
        storage,
        [..."0123456789"].map((name, index) =>
          recorded(index, subscription(name, { url: `http://127.0.0.1:${server.port}/${name}` })),
        ) as [SubscriptionEvent, ...SubscriptionEvent[]],
      );
      // The line is several times as long as one request may take.
      const { results } = await collectOnce({
        storage,
        config: {
          ...config,
          FETCH_ALLOW_PRIVATE_TARGETS: true,
          FETCH_TIMEOUT_MS: 150,
          HOST_MIN_INTERVAL_MS: 50,
        },
      });
      expect(results.map((entry) => entry.status)).toEqual(Array(10).fill("fetched"));
    } finally {
      server.stop(true);
    }
  });

  test("told to stop, it writes what it has and leaves the rest due", async () => {
    await appendSubscriptionEvents(storage, [recorded(0, A), recorded(1, B)]);
    const stop = new AbortController();
    const slow: Fetcher = async (url, init) => {
      if (url === A.url) return fetcher(url, init);
      stop.abort();
      return new Promise(() => {});
    };

    // One at a time, so that A is done when the stop comes.
    const { results, interrupted } = await run({
      fetcher: slow,
      signal: stop.signal,
      config: { ...config, FETCH_CONCURRENCY: 1 },
    });

    expect(interrupted).toBe(true);
    expect(results.map((entry) => entry.id)).toEqual([A.id]);
    expect(await items()).toHaveLength(1);
    expect((await run()).results.map((entry) => entry.id)).toEqual([B.id]);
  });

  test("told to stop while it writes, it was through all the same", async () => {
    await appendSubscriptionEvents(storage, [recorded(0, A)]);
    const stop = new AbortController();
    const real = storage;
    storage = {
      ...real,
      put: async (key, data) => {
        stop.abort();
        await real.put(key, data);
      },
    };
    expect(await run({ signal: stop.signal })).toMatchObject({
      interrupted: false,
      results: [{ written: 1 }],
    });
  });

  test("a storage nothing was ever recorded in is an error that names it", async () => {
    await expect(run()).rejects.toThrow(dir);
    expect(await storage.list("")).toEqual([]);
  });

  test("having unsubscribed from everything is not", async () => {
    await appendSubscriptionEvents(storage, [
      { eventId: "gone", at: new Date(), kind: "unsubscribe", subscriptionId: A.id, userId: USER },
    ]);
    expect(await run()).toEqual({ subscriptions: 0, results: [], interrupted: false });
  });

  test("events it cannot read are an error, and nothing is fetched", async () => {
    await storage.put("events/dt=2026-12-01/broken.parquet", "not parquet");
    await expect(run()).rejects.toThrow(/broken\.parquet/);
    expect(fetched).toEqual([]);
  });

  test("a key an API is asked with, and repeats, is in nothing that is written", async () => {
    const secret = "k3y-of-mine";
    const reference = ["$", "{WORKS}"].join("");
    let status = 200;
    const asked: string[] = [];
    const api = Bun.serve({
      port: 0,
      fetch(request) {
        asked.push(request.url);
        if (new URL(request.url).pathname === "/robots.txt")
          return new Response("", { status: 404 });
        const link = `/works/1?from=${encodeURIComponent(request.url)}`;
        return Response.json(
          { works: [{ link, name: `Work for ${secret}` }], asked: request.url },
          { status, headers: { etag: `"${secret}"` } },
        );
      },
    });
    try {
      const origin = `http://127.0.0.1:${api.port}`;
      const works = subscription("a", {
        kind: "rule",
        url: `${origin}/works`,
        config: {
          fetch: { query: { api_key: reference } },
          rows: { type: "json", each: "works[*]" },
          fields: { url: "link", title: "name" },
        },
      });
      await appendSubscriptionEvents(storage, [recorded(0, works)]);
      const own = {
        config: { ...config, FETCH_ALLOW_PRIVATE_TARGETS: true, HOST_MIN_INTERVAL_MS: 0 },
        secrets: new Map([["WORKS", { value: secret, origin }]]),
        all: true,
      };
      const collect = () => collectOnce({ storage, ...own });

      expect((await collect()).results).toMatchObject([{ status: "fetched", written: 1 }]);
      expect(asked.at(-1)).toBe(`${origin}/works?api_key=${secret}`);
      const [item] = await items();
      expect(item).toMatchObject({ title: "Work for ***" });
      status = 500;
      expect((await collect()).results).toMatchObject([{ status: "failed", error: "HTTP 500" }]);

      let read = "";
      for (const key of await storage.list("")) {
        const data = (await storage.get(key)) as Uint8Array;
        read += key.endsWith(".parquet")
          ? Bun.inspect(await readParquet(data), { depth: 10 })
          : Buffer.from(data).toString();
      }
      expect(read).toContain("Work for ***");
      expect(read).toContain("WORKS");
      expect(read).not.toContain(secret);
    } finally {
      api.stop(true);
    }
  });
});
