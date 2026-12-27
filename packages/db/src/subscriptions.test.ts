import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Subscription } from "@tsuzuri/core";

import { createDatabase, DEFAULT_USER_ID, migrate, projectSubscriptions } from "./index.ts";

const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const subscription = (extra: Partial<Subscription> = {}): Subscription => ({
  id: A,
  userId: DEFAULT_USER_ID,
  kind: "feed",
  url: "https://a.example/feed.xml",
  config: { depth: 2 },
  title: "A",
  siteUrl: "https://a.example/",
  fetchIntervalSeconds: 900,
  disabled: false,
  labels: ["news", "技術"],
  createdAt: new Date("2026-11-01T00:00:00.123Z"),
  ...extra,
});

describeIfDb("projectSubscriptions", () => {
  let handle: ReturnType<typeof createDatabase>;

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 2 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
  });
  beforeEach(async () => {
    await handle.sql`TRUNCATE items, sources CASCADE`;
  });
  afterAll(async () => {
    await handle?.close();
  });

  const project = (...list: Subscription[]) =>
    handle.sql.begin((tx) => projectSubscriptions(tx, list));
  const rows = () =>
    handle.db.query.sources.findMany({ orderBy: (s, { asc }) => asc(s.createdAt) });

  test("writes every column a person decides", async () => {
    await project(subscription());
    expect(await rows()).toMatchObject([
      {
        id: A,
        userId: DEFAULT_USER_ID,
        kind: "feed",
        url: "https://a.example/feed.xml",
        config: { depth: 2 },
        title: "A",
        siteUrl: "https://a.example/",
        fetchIntervalSeconds: 900,
        status: "active",
        labels: ["news", "技術"],
        createdAt: new Date("2026-11-01T00:00:00.123Z"),
      },
    ]);
  });

  test("changes a row in place and leaves its fetch state alone", async () => {
    await project(subscription());
    await handle.sql`UPDATE sources SET etag = 'e', consecutive_failures = 4`;

    await project(subscription({ title: null, labels: [], fetchIntervalSeconds: 60 }));

    expect(await rows()).toMatchObject([
      { id: A, title: null, labels: [], fetchIntervalSeconds: 60, etag: "e" },
    ]);
    expect((await rows())[0]?.consecutiveFailures).toBe(4);
  });

  test("does not touch a row that is already right", async () => {
    await project(subscription());
    const [before] = await rows();
    await project(subscription());
    expect((await rows())[0]?.updatedAt).toEqual(before?.updatedAt as Date);
  });

  test("what the collector found survives, except under a subscription turned off", async () => {
    await project(subscription());
    await handle.sql`UPDATE sources SET status = 'degraded'`;

    await project(subscription({ title: "renamed" }));
    expect((await rows())[0]?.status).toBe("degraded");

    await project(subscription({ disabled: true }));
    expect((await rows())[0]?.status).toBe("disabled");

    await project(subscription({ disabled: false }));
    expect((await rows())[0]?.status).toBe("active");
  });

  test("removes rows that are not in the list and says which", async () => {
    await project(subscription(), subscription({ id: B, url: "https://b.example/f" }));
    expect(await project(subscription())).toEqual([{ id: B, url: "https://b.example/f" }]);
    expect((await rows()).map((row) => row.id)).toEqual([A]);
    expect(await project()).toEqual([{ id: A, url: "https://a.example/feed.xml" }]);
    expect(await rows()).toEqual([]);
  });

  test("rows that do not change are not locked against links to them", async () => {
    await project(subscription(), subscription({ id: B, url: "https://b.example/f" }));
    await handle.sql`
      INSERT INTO items (id, url, canonical_url, published_at)
      VALUES ('i', 'https://b.example/1', 'https://b.example/1', now())
    `;
    // A load links an item to each while the projection is still open.
    await handle.sql.begin(async (tx) => {
      await projectSubscriptions(tx, [
        subscription({ labels: ["renamed"] }),
        subscription({ id: B, url: "https://b.example/f" }),
      ]);
      await handle.sql.begin(async (load) => {
        await load`SET LOCAL lock_timeout = '500ms'`;
        await load`INSERT INTO item_sources (item_id, source_id) VALUES ('i', ${A}), ('i', ${B})`;
        await load`SELECT id FROM sources WHERE id = ${B} FOR UPDATE`;
      });
    });
    expect((await rows()).find((row) => row.id === A)?.labels).toEqual(["renamed"]);
  });

  test("a url edited by hand is put back", async () => {
    await project(subscription());
    await handle.sql`UPDATE sources SET url = 'https://edited.example/'`;
    await project(subscription());
    expect((await rows())[0]?.url).toBe("https://a.example/feed.xml");
  });

  test("a new subscription may take the URL of one it replaces", async () => {
    await project(subscription());
    await project(subscription({ id: B }));
    expect((await rows()).map((row) => row.id)).toEqual([B]);
  });

  test("the items of a removed subscription stay, only their link goes", async () => {
    await project(subscription());
    await handle.sql`
      INSERT INTO items (id, url, canonical_url, published_at)
      VALUES ('i', 'https://a.example/1', 'https://a.example/1', now())
    `;
    await handle.sql`INSERT INTO item_sources (item_id, source_id) VALUES ('i', ${A})`;
    await project();
    const [count] = await handle.sql<{ items: number; links: number }[]>`
      SELECT (SELECT count(*)::int FROM items) AS items,
             (SELECT count(*)::int FROM item_sources) AS links
    `;
    expect(count).toEqual({ items: 1, links: 0 });
  });
});
