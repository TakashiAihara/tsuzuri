import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, DEFAULT_USER_ID, migrate } from "@tsuzuri/db";
import { fileStorage, readItemStateEvents, readSubscriptionEvents } from "@tsuzuri/store";

import { whenFree } from "./lock.ts";

/**
 * The daemon as a process, for what only its entry point decides: whether it
 * fetches at all. Everything it is made of is tested on its own.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

describeIfDb("the daemon process", () => {
  let handle: ReturnType<typeof createDatabase>;
  let dir: string;
  let hits = 0;
  /** The feed takes longer to answer than a round has. */
  let slow = false;
  const feed = Bun.serve({
    port: 0,
    fetch: async () => {
      hits += 1;
      if (slow) await Bun.sleep(10_000);
      return new Response(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><item><title>Post</title>
         <link>https://a.example/1</link></item></channel></rss>`,
        { headers: { "content-type": "application/rss+xml" } },
      );
    },
  });

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 2 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
  });
  beforeEach(async () => {
    await handle.sql`TRUNCATE items, item_state, sources, loaded_objects CASCADE`;
    // Subscribed to before there were events, and due.
    await handle.sql`
      INSERT INTO sources (user_id, kind, url)
      VALUES (${DEFAULT_USER_ID}, 'feed', ${`http://127.0.0.1:${feed.port}/feed.xml`})
    `;
    hits = 0;
  });
  afterAll(async () => {
    feed.stop(true);
    await handle?.close();
  });

  /** Runs the daemon while `work` does, then stops it as a supervisor would. */
  async function withDaemon<T>(
    env: Record<string, string>,
    work: (base: string) => Promise<T>,
  ): Promise<{ result: T; code: number }> {
    // A port nobody listens on right now; PORT=0 is not a setting it takes.
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port;
    await probe.stop(true);
    const daemon = Bun.spawn(["bun", "run", `${import.meta.dir}/index.ts`], {
      env: {
        ...process.env,
        DATABASE_URL: DATABASE_URL as string,
        TSUZURI_STORAGE: `file://${dir}`,
        SPOOL_DIR: join(dir, ".spool"),
        PORT: String(port),
        FETCH_ALLOW_PRIVATE_TARGETS: "true",
        ...env,
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      await until(async () => (await fetch(`${base}/health`).catch(() => null))?.ok === true);
      const result = await work(base);
      daemon.kill("SIGTERM");
      return { result, code: await daemon.exited };
    } finally {
      daemon.kill("SIGKILL");
    }
  }

  async function until(condition: () => Promise<boolean> | boolean): Promise<void> {
    for (let i = 0; i < 2000; i += 1) {
      if (await condition()) return;
      await Bun.sleep(10);
    }
    throw new Error("condition not reached");
  }

  const collectorFeature = async (base: string) => {
    const report = (await (await fetch(`${base}/doctor`)).json()) as {
      features: { collector: { enabled: boolean } };
    };
    return report.features.collector.enabled;
  };

  test("fetches what is due as soon as it is up", async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-daemon-"));
    try {
      const { result, code } = await withDaemon({}, async (base) => {
        // Refused while the first tick is still fetching, so an answer means it
        // is done, and nothing else asked for the feed.
        await until(() => hits > 0);
        await until(
          async () => (await fetch(`${base}/ingest/run`, { method: "POST" })).status === 200,
        );
        expect(hits).toBe(1);
        return collectorFeature(base);
      });
      expect(result).toBe(true);
      expect(code).toBe(0);
      const storage = fileStorage(dir);
      expect(await storage.list("items/")).toHaveLength(1);
      expect(await storage.list("_state/")).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("with COLLECTOR_ENABLED=false it records subscriptions but neither fetches nor writes fetch state", async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-daemon-"));
    try {
      const { result, code } = await withDaemon({ COLLECTOR_ENABLED: "false" }, async (base) => {
        // The test above sees a fetch within this time.
        await Bun.sleep(1000);
        return collectorFeature(base);
      });
      expect(result).toBe(false);
      expect(code).toBe(0);
      expect(hits).toBe(0);
      const storage = fileStorage(dir);
      expect(await readSubscriptionEvents(storage)).toHaveLength(1);
      expect(await storage.list("_state/")).toEqual([]);
      expect(await storage.list("_runs/")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  describe("with rounds from a schedule", () => {
    const onDemand = { LOOPS_ENABLED: "false", SPOOL_ENABLED: "false" };

    async function round(env: Record<string, string> = {}) {
      const process_ = Bun.spawn(["bun", "run", `${import.meta.dir}/round.ts`], {
        env: {
          ...process.env,
          DATABASE_URL: DATABASE_URL as string,
          TSUZURI_STORAGE: `file://${dir}`,
          FETCH_ALLOW_PRIVATE_TARGETS: "true",
          SPOOL_ENABLED: "false",
          ...env,
        },
        stdout: "ignore",
        stderr: "pipe",
      });
      const said = await new Response(process_.stderr).text();
      return { code: await process_.exited, said };
    }
    const count = async () =>
      ((await handle.sql`SELECT count(*)::int AS n FROM items`)[0] as { n: number }).n;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "tsuzuri-daemon-"));
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    test("a round fetches, loads, clusters and ends; the next has nothing to fetch", async () => {
      const first = await round({ CLUSTERING_ENABLED: "true" });
      expect(first.said).toContain("fetch: 1 of 1 subscriptions, 0 failed");
      expect(first.said).toContain("load: 1 new articles");
      expect(first.said).toContain("embed: off");
      expect(first.code).toBe(0);
      expect(await count()).toBe(1);
      const [row] = await handle.sql`SELECT count(*)::int AS n FROM item_clusters`;
      expect(row).toEqual({ n: 1 });

      const second = await round();
      expect(second.said).toContain("fetch: 0 of 1 subscriptions");
      expect(hits).toBe(1);
    }, 60_000);

    test("with COLLECTOR_ENABLED=false a round does not fetch", async () => {
      const { said, code } = await round({ COLLECTOR_ENABLED: "false" });
      expect(said).toContain("fetch: off");
      expect(code).toBe(0);
      expect(hits).toBe(0);
      expect(await fileStorage(dir).list("_state/")).toEqual([]);
    }, 60_000);

    test("only one round runs at a time", async () => {
      const both = await Promise.all([round(), round()]);
      expect(both.map(({ code }) => code)).toEqual([0, 0]);
      expect(hits).toBe(1);
      expect(await count()).toBe(1);
    }, 60_000);

    test("a round that is not needed prepares nothing", async () => {
      slow = true;
      const first = round({ ROUND_MAX_SECONDS: "4" });
      await until(() => hits > 0);
      const second = await round();
      slow = false;
      expect(second.said).toContain("another round is running");
      expect(second.said).not.toContain("storage:");
      expect(second.code).toBe(0);
      expect((await first).code).toBe(0);
    }, 60_000);

    test("a round out of time leaves the rest to the next one", async () => {
      slow = true;
      const cut = await round({ ROUND_MAX_SECONDS: "2" });
      slow = false;
      expect(cut.said).toContain("stopped after 2 s");
      expect(cut.code).toBe(0);
      expect(await count()).toBe(0);
      await round();
      expect(await count()).toBe(1);
    }, 60_000);

    test("a round out of time does not wait for what another process holds", async () => {
      let release = () => {};
      const held = whenFree(handle.sql, "loader", () => new Promise<void>((r) => (release = r)));
      const started = Date.now();
      const { code, said } = await round({ ROUND_MAX_SECONDS: "1" });
      const took = Date.now() - started;
      release();
      await held;
      expect(said).toContain("stopped after 1 s");
      expect(code).toBe(0);
      expect(took).toBeLessThan(10_000);
      expect(await count()).toBe(0);
      await round();
      expect(await count()).toBe(1);
    }, 60_000);

    test("a round that loses PostgreSQL gives up instead of waiting for ever", async () => {
      slow = true;
      const ending = round();
      await until(() => hits > 0);
      await handle.sql`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle in transaction'
      `;
      const { code, said } = await ending;
      slow = false;
      expect(said).toContain("the round was given up");
      expect(code).toBe(1);
      expect((await round()).code).toBe(0);
      expect(await count()).toBe(1);
    }, 60_000);

    test("an object that cannot be loaded makes the round fail", async () => {
      await fileStorage(dir).put(
        "items/dt=2000-01-01/20000101T000000Z-00000000.parquet",
        new TextEncoder().encode("not parquet"),
      );
      // The daemon has started on this storage before a round ever does.
      const { code, said } = await round();
      expect(said).toContain("load failed");
      expect(said).toContain("20000101T000000Z-00000000.parquet");
      expect(code).toBe(1);
    }, 60_000);

    test("what falls due before the next round is fetched in this one", async () => {
      await round();
      // Due in an hour, give or take a tenth.
      expect((await round({ ROUND_INTERVAL_SECONDS: "6000" })).said).toContain("fetch: 0 of 1");
      expect((await round({ ROUND_INTERVAL_SECONDS: "8000" })).said).toContain("fetch: 1 of 1");
    }, 60_000);

    test("the daemon does nothing by itself, and fetches when it is asked", async () => {
      const { code } = await withDaemon(onDemand, async (base) => {
        // The first test sees a fetch within this time.
        await Bun.sleep(1000);
        expect(hits).toBe(0);
        const run = await fetch(`${base}/ingest/run`, { method: "POST" });
        expect(await run.json()).toMatchObject({ polled: 1, inserted: 1, failed: 0 });

        // What a round wrote since is known to the next request: nothing is due.
        await round({ ROUND_MAX_SECONDS: "60" });
        const again = await fetch(`${base}/ingest/run`, { method: "POST" });
        expect(await again.json()).toMatchObject({ polled: 0 });
        expect(hits).toBe(1);
      });
      expect(code).toBe(0);
    }, 60_000);

    test("stopping does not wait for a request that waits for a round", async () => {
      const chat = {
        CHAT_PROVIDER: "openai-compatible",
        CHAT_BASE_URL: "http://127.0.0.1:1",
        CHAT_MODEL: "none",
      };
      let release = () => {};
      const held = whenFree(
        handle.sql,
        "enrichment",
        () => new Promise<void>((r) => (release = r)),
      );
      try {
        let answer: Promise<Response> | undefined;
        const { code } = await withDaemon({ ...onDemand, ...chat }, async (base) => {
          answer = fetch(`${base}/enrich`, {
            method: "POST",
            body: JSON.stringify({ since: "1h" }),
          });
          await until(async () => {
            const rows = await handle.sql`
              SELECT 1 FROM pg_locks JOIN pg_database ON pg_database.oid = database
              WHERE datname = current_database() AND locktype = 'advisory' AND NOT granted
            `;
            return rows.length > 0;
          });
        });
        expect(code).toBe(0);
        expect((await answer)?.status).toBe(500);
      } finally {
        release();
        await held;
      }
    }, 20_000);

    test("a feed added while the daemon runs is fetched by the next round", async () => {
      await withDaemon(onDemand, async (base) => {
        const added = await fetch(`${base}/sources`, {
          method: "POST",
          body: JSON.stringify({ url: `http://127.0.0.1:${feed.port}/other.xml` }),
        });
        expect(added.status).toBe(201);
        const { said } = await round();
        expect(said).toContain("fetch: 2 of 2 subscriptions");
        const { sources } = (await (await fetch(`${base}/sources`)).json()) as {
          sources: unknown[];
        };
        expect(sources).toHaveLength(2);
      });
    }, 60_000);
  });

  test("does not start when it could not keep what is read", async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-daemon-"));
    try {
      await writeFile(join(dir, ".spool"), "in the way");
      const daemon = Bun.spawn(["bun", "run", `${import.meta.dir}/index.ts`], {
        env: {
          ...process.env,
          DATABASE_URL: DATABASE_URL as string,
          TSUZURI_STORAGE: `file://${dir}`,
          SPOOL_DIR: join(dir, ".spool"),
          COLLECTOR_ENABLED: "false",
        },
        stdout: "ignore",
        stderr: "pipe",
      });
      expect(await daemon.exited).not.toBe(0);
      expect(await new Response(daemon.stderr).text()).toContain("cannot use the spool");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("does not start without a disk when it is not told where storage is", async () => {
    const { TSUZURI_STORAGE: _, ...env } = process.env;
    const daemon = Bun.spawn(["bun", "run", `${import.meta.dir}/index.ts`], {
      env: { ...env, DATABASE_URL: DATABASE_URL as string, SPOOL_ENABLED: "false" },
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await daemon.exited).not.toBe(0);
    expect(await new Response(daemon.stderr).text()).toContain("TSUZURI_STORAGE is not set");
  }, 60_000);

  test("what was read is in storage once the daemon has stopped", async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-daemon-"));
    try {
      const listed = async (base: string) =>
        (
          (await (await fetch(`${base}/items?unread=false`)).json()) as {
            items: { id: string; readAt: string | null }[];
          }
        ).items;
      const { result, code } = await withDaemon({}, async (base) => {
        await until(
          async () => (await fetch(`${base}/ingest/run`, { method: "POST" })).status === 200,
        );
        const [item] = await listed(base);
        const marking = await fetch(`${base}/items/${item?.id}/state`, {
          method: "POST",
          body: JSON.stringify({ read: true }),
        });
        expect(marking.status).toBe(200);
        return listed(base);
      });
      expect(code).toBe(0);
      expect(result[0]?.readAt).not.toBeNull();
      expect(await readItemStateEvents(fileStorage(dir))).toMatchObject([
        { kind: "read", itemId: result[0]?.id },
      ]);

      // The next one finds an empty database.
      await handle.sql`TRUNCATE items, item_state, sources, loaded_objects CASCADE`;
      const next = await withDaemon({}, async (base) => {
        await until(async () => (await listed(base)).length > 0);
        return listed(base);
      });
      expect(next.result).toEqual(result);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
