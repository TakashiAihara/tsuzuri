import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase, DEFAULT_USER_ID, migrate } from "@tsuzuri/db";
import { fileStorage, readItemStateEvents, readSubscriptionEvents } from "@tsuzuri/store";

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
  const feed = Bun.serve({
    port: 0,
    fetch: () => {
      hits += 1;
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
