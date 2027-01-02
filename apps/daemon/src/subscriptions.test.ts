import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldSubscriptions } from "@tsuzuri/core";
import { createDatabase, DEFAULT_USER_ID, migrate } from "@tsuzuri/db";
import {
  appendSubscriptionEvents,
  fileStorage,
  readSubscriptionEvents,
  type Storage,
} from "@tsuzuri/store";

import {
  createSubscriptions,
  type NewSubscription,
  SubscriptionStorageError,
  type Subscriptions,
} from "./subscriptions.ts";

/**
 * The subscription list against a real PostgreSQL and a real file store.
 *
 * Every test asks the same question in the end: does `sources` show what the
 * events in storage add up to, also after something went wrong in between.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const A = "https://a.example/feed.xml";
const B = "https://b.example/feed.xml";

const draft = (url: string, extra: Partial<NewSubscription> = {}): NewSubscription => ({
  url,
  kind: "feed",
  config: {},
  title: null,
  siteUrl: null,
  fetchIntervalSeconds: 3600,
  labels: [],
  ...extra,
});

describeIfDb("subscriptions", () => {
  let handle: ReturnType<typeof createDatabase>;
  let dir: string;
  let storage: Storage;
  let logged: string[];
  let subscriptions: Subscriptions;

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 4 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
  });
  beforeEach(async () => {
    await handle.sql`TRUNCATE items, sources, loaded_objects CASCADE`;
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-subscriptions-"));
    storage = fileStorage(dir);
    logged = [];
    subscriptions = start();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await handle?.close();
  });

  /** A daemon's view of the list, as after a restart. */
  const start = (over: Partial<Parameters<typeof createSubscriptions>[0]> = {}) =>
    createSubscriptions({
      sql: handle.sql,
      storage,
      log: (message) => logged.push(message),
      ...over,
    });

  type Shown = { id: string; url: string; title: string | null; status: string; labels: string[] };
  const shown = async (): Promise<Shown[]> => [
    ...(await handle.sql<Shown[]>`
      SELECT id, url, title, status, labels FROM sources ORDER BY url
    `),
  ];
  const recorded = async () => foldSubscriptions(await readSubscriptionEvents(storage));

  async function subscribe(url: string, extra: Partial<NewSubscription> = {}): Promise<string> {
    const subscription = await subscriptions.subscribe(draft(url, extra));
    if (!subscription) throw new Error(`already subscribed to ${url}`);
    return subscription.id;
  }

  describe("changes", () => {
    test("each is recorded in storage and shown in PostgreSQL", async () => {
      const id = await subscribe(A, { title: "A", labels: ["news"] });
      expect(await shown()).toEqual([
        { id, url: A, title: "A", status: "active", labels: ["news"] },
      ]);
      expect((await recorded()).map((s) => [s.id, s.labels])).toEqual([[id, ["news"]]]);

      await subscriptions.update(id, { disabled: true, labels: { add: ["tech"] } });
      expect(await shown()).toMatchObject([{ status: "disabled", labels: ["news", "tech"] }]);
      expect(await recorded()).toMatchObject([{ disabled: true, labels: ["news", "tech"] }]);

      await subscriptions.unsubscribe(id);
      expect(await shown()).toEqual([]);
      expect(await recorded()).toEqual([]);
    });

    test("a URL is subscribed to once, and subscribing again after leaving is a new id", async () => {
      const first = await subscribe(A);
      expect(await subscriptions.subscribe(draft(A))).toBeNull();
      expect(await storage.list("events/")).toHaveLength(1);

      await subscriptions.unsubscribe(first);
      const second = await subscribe(A);
      expect(second).not.toBe(first);
      expect((await recorded()).map((s) => s.id)).toEqual([second]);
    });

    test("made at the same time, each sees the one before it", async () => {
      const results = await Promise.all([
        subscriptions.subscribe(draft(A)),
        subscriptions.subscribe(draft(A)),
        subscriptions.subscribe(draft(B)),
      ]);
      expect(results.map((result) => result !== null)).toEqual([true, false, true]);
      expect((await shown()).map((row) => row.url)).toEqual([A, B]);
      expect((await recorded()).map((s) => s.url).sort()).toEqual([A, B]);
    });

    test("two label changes at the same time both hold", async () => {
      const id = await subscribe(A, { labels: ["old"] });
      await Promise.all([
        subscriptions.update(id, { labels: { add: ["one"] } }),
        subscriptions.update(id, { labels: { add: ["two"], remove: ["old"] } }),
      ]);
      expect((await shown())[0]?.labels).toEqual(["one", "two"]);
    });

    test("asking for what is already so records nothing", async () => {
      const id = await subscribe(A, { labels: ["news"] });
      expect(await subscriptions.update(id, { disabled: false, labels: { add: ["news"] } })).toBe(
        true,
      );
      expect(await storage.list("events/")).toHaveLength(1);
    });

    test("changing or leaving something that is not there is false, not an error", async () => {
      const id = "11111111-1111-4111-8111-111111111111";
      expect(await subscriptions.update(id, { disabled: true })).toBe(false);
      expect(await subscriptions.unsubscribe(id)).toBe(false);
      expect(await subscriptions.unsubscribe("not-a-uuid")).toBe(false);
      expect(await storage.list("events/")).toEqual([]);
    });

    test("a clock that stepped back does not put a change before the one it follows", async () => {
      let clock = new Date("2026-12-01T12:00:00Z");
      subscriptions = start({ now: () => clock });
      const id = await subscribe(A);
      await subscriptions.update(id, { disabled: true });
      clock = new Date("2026-12-01T11:00:00Z");
      await subscriptions.update(id, { disabled: false });
      expect((await recorded())[0]?.disabled).toBe(false);

      // Also across a restart, where the last time is only in storage.
      subscriptions = start({ now: () => clock });
      await subscriptions.unsubscribe(id);
      expect(await recorded()).toEqual([]);
    });
  });

  describe("import", () => {
    test("is one batch, and only adds", async () => {
      const id = await subscribe(A, { title: "Mine", labels: ["kept"] });

      const result = await subscriptions.importFeeds([
        draft(A, { title: "Theirs", labels: ["new"] }),
        draft(B, { title: "B", labels: ["new", "other"] }),
      ]);

      expect(result).toMatchObject({ skipped: 1, relabelled: 1 });
      expect(result.imported.map((s) => s.url)).toEqual([B]);
      expect(await storage.list("events/")).toHaveLength(2);
      expect(await shown()).toMatchObject([
        { id, title: "Mine", labels: ["kept", "new"] },
        { url: B, title: "B", labels: ["new", "other"] },
      ]);
    });

    test("the same file a second time changes and records nothing", async () => {
      const file = [draft(A, { labels: ["x"] }), draft(B)];
      await subscriptions.importFeeds(file);
      const again = await subscriptions.importFeeds(file);
      expect(again).toEqual({ imported: [], skipped: 2, relabelled: 0 });
      expect(await storage.list("events/")).toHaveLength(1);
    });

    test("does not turn a disabled subscription back on", async () => {
      const id = await subscribe(A);
      await subscriptions.update(id, { disabled: true });
      await subscriptions.importFeeds([draft(A, { labels: ["x"] })]);
      expect(await shown()).toMatchObject([{ status: "disabled", labels: ["x"] }]);
    });

    test("an empty file records nothing", async () => {
      expect(await subscriptions.importFeeds([])).toEqual({
        imported: [],
        skipped: 0,
        relabelled: 0,
      });
      expect(await storage.list("events/")).toEqual([]);
    });
  });

  describe("when something fails", () => {
    /** The real store, with a put that can be told to fail before or after writing. */
    const failing = () => {
      const real = storage;
      const control: { fail: "before" | "after" | null } = { fail: null };
      storage = {
        ...real,
        put: async (key, data) => {
          if (control.fail === "before") throw new Error("storage is down");
          await real.put(key, data);
          if (control.fail === "after") throw new Error("timed out");
        },
      };
      subscriptions = start();
      return control;
    };

    test("a change storage did not take is not shown, and can be made again", async () => {
      const control = failing();
      const id = await subscribe(A);
      control.fail = "before";

      const failed = subscriptions.subscribe(draft(B));
      await expect(failed).rejects.toBeInstanceOf(SubscriptionStorageError);
      await expect(subscriptions.unsubscribe(id)).rejects.toThrow(/storage is down/);
      expect((await shown()).map((row) => row.url)).toEqual([A]);
      expect((await subscriptions.list()).map((s) => s.url)).toEqual([A]);

      control.fail = null;
      expect(await subscriptions.subscribe(draft(B))).not.toBeNull();
      expect((await shown()).map((row) => row.url)).toEqual([A, B]);
    });

    test("a write that arrived although it reported failure counts, once", async () => {
      const control = failing();
      await subscribe(A);
      control.fail = "after";
      await expect(subscriptions.subscribe(draft(B))).rejects.toThrow(/timed out/);
      control.fail = null;

      // Trying again finds it instead of recording a second subscription.
      expect(await subscriptions.subscribe(draft(B))).toBeNull();
      expect((await shown()).map((row) => row.url)).toEqual([A, B]);
      expect(await recorded()).toHaveLength(2);
    });

    test("one that is recorded but could not be shown is shown by the next caller", async () => {
      const real = storage;
      storage = {
        ...real,
        put: async (key, data) => {
          await real.put(key, data);
          await handle.sql.unsafe(
            "ALTER TABLE sources ADD CONSTRAINT refuse CHECK (url = '')  NOT VALID",
          );
        },
      };
      subscriptions = start();
      try {
        await expect(subscriptions.subscribe(draft(A))).rejects.toThrow(/refuse/);
        expect(await shown()).toEqual([]);
      } finally {
        await handle.sql`ALTER TABLE sources DROP CONSTRAINT IF EXISTS refuse`;
      }
      expect((await subscriptions.list()).map((s) => s.url)).toEqual([A]);
      expect((await shown()).map((row) => row.url)).toEqual([A]);
    });

    test("a slow write to storage holds no lock in PostgreSQL", async () => {
      const id = await subscribe(A);
      const real = storage;
      let checked = false;
      storage = {
        ...real,
        put: async (key, data) => {
          await handle.sql.begin(async (tx) => {
            await tx`SET LOCAL lock_timeout = '500ms'`;
            await tx`SELECT id FROM sources FOR UPDATE`;
          });
          checked = true;
          await real.put(key, data);
        },
      };
      subscriptions = start();
      await subscriptions.update(id, { labels: { add: ["x"] } });
      expect(checked).toBe(true);
      expect((await shown())[0]?.labels).toEqual(["x"]);
    });

    describe("a write that was reported as failed and arrives much later", () => {
      /** Holds failed writes back; `arrive` lets them land. */
      const delaying = () => {
        const real = storage;
        const late: (() => Promise<void>)[] = [];
        const control = {
          fail: false,
          arrive: async () => {
            for (const put of late.splice(0)) await put();
          },
        };
        storage = {
          ...real,
          put: async (key, data) => {
            if (!control.fail) return real.put(key, data);
            late.push(() => real.put(key, data));
            throw new Error("timed out");
          },
        };
        // A clock that runs backwards, so that only the order given out counts.
        let clock = Date.parse("2026-12-01T00:00:00Z");
        subscriptions = start({
          now: () => {
            clock -= 1000;
            return new Date(clock);
          },
        });
        return control;
      };

      test("does not replace the retry that succeeded, nor come back when that is left", async () => {
        const control = delaying();
        control.fail = true;
        await expect(subscriptions.subscribe(draft(A))).rejects.toThrow(/timed out/);
        control.fail = false;
        const id = await subscribe(A, { labels: ["mine"] });
        await control.arrive();

        await subscriptions.rebuild();
        expect(await shown()).toMatchObject([{ id, labels: ["mine"] }]);

        await subscriptions.unsubscribe(id);
        await subscriptions.rebuild();
        expect(await shown()).toEqual([]);
      });

      test("does not undo what was decided since", async () => {
        const control = delaying();
        const id = await subscribe(A);
        control.fail = true;
        await expect(subscriptions.unsubscribe(id)).rejects.toThrow(/timed out/);
        await expect(subscriptions.subscribe(draft(B))).rejects.toThrow(/timed out/);
        control.fail = false;
        // Another change altogether.
        const c = "https://c.example/feed.xml";
        await subscribe(c);
        await control.arrive();

        await subscriptions.rebuild();

        expect((await shown()).map((row) => row.url)).toEqual([A, c]);
        // Said once: the change after that is about nothing else.
        const before = (await readSubscriptionEvents(storage)).length;
        await subscriptions.update(id, { disabled: true });
        expect(await readSubscriptionEvents(storage)).toHaveLength(before + 1);
      });

      for (const [asked, again] of [
        [
          "an update to what it is already",
          (id: string) => subscriptions.update(id, { disabled: false }),
        ],
        ["an import that changes nothing", () => subscriptions.importFeeds([draft(A)])],
        ["a subscribe to what is subscribed to", () => subscriptions.subscribe(draft(A))],
        ["leaving what is not there", () => subscriptions.unsubscribe(crypto.randomUUID())],
        ["an update of what is not there", () => subscriptions.update(crypto.randomUUID(), {})],
      ] as const) {
        test(`${asked}, answered after a failed write, still holds when that write arrives`, async () => {
          const control = delaying();
          const id = await subscribe(A);
          control.fail = true;
          await expect(subscriptions.update(id, { disabled: true })).rejects.toThrow(/timed out/);
          control.fail = false;
          await again(id);
          await control.arrive();

          await subscriptions.rebuild();
          expect(await subscriptions.list()).toMatchObject([{ id, disabled: false }]);

          // And with nothing in doubt, it records nothing.
          const before = (await readSubscriptionEvents(storage)).length;
          await again(id);
          expect(await readSubscriptionEvents(storage)).toHaveLength(before);
        });
      }
    });

    test("of two live subscriptions to one URL, leaving the one that shows leaves both", async () => {
      await subscribe(A);
      const [event] = await readSubscriptionEvents(storage);
      if (event?.kind !== "subscribe") throw new Error("expected a subscribe event");
      const newer = {
        ...event.subscription,
        id: crypto.randomUUID(),
        createdAt: new Date(event.subscription.createdAt.getTime() + 1000),
      };
      await appendSubscriptionEvents(storage, [
        { ...event, eventId: "other-daemon", subscription: newer },
      ]);
      subscriptions = start();
      expect((await subscriptions.list()).map((s) => s.id)).toEqual([newer.id]);
      expect(logged).toEqual([`dropped ${A}: a newer subscription has its URL`]);

      await subscriptions.unsubscribe(newer.id);

      expect(await subscriptions.list()).toEqual([]);
      expect(await recorded()).toEqual([]);
      expect(await shown()).toEqual([]);
    });

    test("a rebuild waits for a read already under way, so the older one cannot win", async () => {
      await subscribe(A);
      const real = storage;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      storage = {
        ...real,
        list: async (prefix) => {
          const keys = await real.list(prefix);
          reads += 1;
          if (reads === 1) await gate;
          return keys;
        },
      };
      subscriptions = start();
      const slow = subscriptions.list();
      const rebuilt = subscriptions.rebuild();
      const added = subscriptions.subscribe(draft(B));
      await Bun.sleep(100);
      release();
      await Promise.all([slow, rebuilt, added]);

      expect((await shown()).map((row) => row.url)).toEqual([A, B]);
      expect(logged).toEqual([]);
    });

    test("a value PostgreSQL refuses is never recorded", async () => {
      await subscribe(A);
      await expect(subscriptions.subscribe(draft(B, { title: "a\u0000b" }))).rejects.toThrow();
      await expect(
        subscriptions.subscribe(draft(B, { fetchIntervalSeconds: 5_000_000_000 })),
      ).rejects.toThrow();
      expect(await storage.list("events/")).toHaveLength(1);
      // And it does not get in the way of what comes next.
      await subscribe(B);
      expect((await shown()).map((row) => row.url)).toEqual([A, B]);
    });

    test("events that cannot be read stop everything rather than shorten the list", async () => {
      await subscribe(A);
      await storage.put("events/dt=2000-01-01/broken.parquet", "not parquet");
      subscriptions = start();

      await expect(subscriptions.list()).rejects.toThrow(/broken\.parquet/);
      await expect(subscriptions.subscribe(draft(B))).rejects.toThrow(/broken\.parquet/);
      expect((await shown()).map((row) => row.url)).toEqual([A]);
    });

    test("a read that failed is tried again by the next caller", async () => {
      await subscribe(A);
      const real = storage;
      let down = true;
      storage = {
        ...real,
        list: async (prefix) => {
          if (down) throw new Error("storage is down");
          return real.list(prefix);
        },
      };
      subscriptions = start();
      await expect(subscriptions.list()).rejects.toThrow(/storage is down/);
      down = false;
      expect((await subscriptions.list()).map((s) => s.url)).toEqual([A]);
    });
  });

  describe("starting", () => {
    test("records the subscriptions that exist only in PostgreSQL, with their ids and dates", async () => {
      await handle.sql`
        INSERT INTO sources (id, user_id, kind, url, title, site_url, config, status, labels,
                             fetch_interval_seconds, created_at)
        VALUES
          ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ${DEFAULT_USER_ID}, 'feed', ${A}, 'A',
           'https://a.example/', '{"depth": 2}', 'disabled', '{}', 900, '2026-10-01T00:00:00Z'),
          ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ${DEFAULT_USER_ID}, 'feed', ${B}, NULL,
           NULL, '{}', 'degraded', '{}', 3600, '2026-10-02T00:00:00Z')
      `;

      await subscriptions.list();

      expect(await recorded()).toEqual([
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          userId: DEFAULT_USER_ID,
          kind: "feed",
          url: A,
          title: "A",
          siteUrl: "https://a.example/",
          config: { depth: 2 },
          disabled: true,
          labels: [],
          fetchIntervalSeconds: 900,
          createdAt: new Date("2026-10-01T00:00:00Z"),
        },
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          userId: DEFAULT_USER_ID,
          kind: "feed",
          url: B,
          title: null,
          siteUrl: null,
          config: {},
          // The collector's finding, which is not the person's to record.
          disabled: false,
          labels: [],
          fetchIntervalSeconds: 3600,
          createdAt: new Date("2026-10-02T00:00:00Z"),
        },
      ]);
      expect((await shown()).map((row) => row.status)).toEqual(["disabled", "degraded"]);

      // Once: a second start finds events and leaves them be.
      await start().list();
      expect(await storage.list("events/")).toHaveLength(1);
    });

    test("with nothing anywhere it records nothing", async () => {
      expect(await subscriptions.list()).toEqual([]);
      expect(await storage.list("events/")).toEqual([]);
    });

    test("once there are events storage decides, and a row it never heard of is named", async () => {
      const id = await subscribe(A);
      await handle.sql`INSERT INTO sources (user_id, kind, url) VALUES (${DEFAULT_USER_ID}, 'feed', ${B})`;
      await handle.sql`UPDATE sources SET title = 'edited by hand' WHERE id = ${id}`;

      await start().list();

      expect(await shown()).toMatchObject([{ id, title: null }]);
      expect(logged.filter((line) => line.includes("dropped"))).toEqual([
        `dropped ${B}: it was in PostgreSQL but not in storage`,
      ]);
    });

    test("everything unsubscribed is still something recorded, not a first start", async () => {
      const id = await subscribe(A);
      await subscriptions.unsubscribe(id);
      await handle.sql`INSERT INTO sources (user_id, kind, url) VALUES (${DEFAULT_USER_ID}, 'feed', ${B})`;
      expect(await start().list()).toEqual([]);
      expect(await shown()).toEqual([]);
    });
  });

  test("rebuild reads storage again and restores a dropped table", async () => {
    const a = await subscribe(A, { title: "A", labels: ["news", "技術"] });
    const b = await subscribe(B);
    await subscriptions.update(b, { disabled: true });
    const before = await shown();
    const list = await subscriptions.list();
    await handle.sql`DELETE FROM sources`;

    await subscriptions.rebuild();

    expect(await shown()).toEqual(before);
    expect(before.map((row) => row.id)).toEqual([a, b]);
    expect(await subscriptions.list()).toEqual(list);
  });
});
