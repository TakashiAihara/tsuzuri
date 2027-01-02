import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldItemStates, type ItemState } from "@tsuzuri/core";
import { createDatabase, DEFAULT_USER_ID, migrate, readItemStates } from "@tsuzuri/db";
import { fileStorage, readItemStateEvents, type Storage } from "@tsuzuri/store";
import type postgres from "postgres";

import { createItemStates, type ItemStates } from "./item-state.ts";
import { NotReadyError } from "./journal.ts";
import { SpoolError } from "./spool.ts";

/**
 * Reads and stars against a real PostgreSQL, a real file store and a real
 * spool.
 *
 * Most tests end in the same question: do the events in storage add up to what
 * item_state shows, also after something went wrong in between. A second
 * createItemStates on the same directories is the daemon after a restart.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

describeIfDb("item states", () => {
  let handle: ReturnType<typeof createDatabase>;
  let dir: string;
  let storage: Storage;
  let logged: string[];
  let clock: Date;
  let states: ItemStates;

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 4 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
  });
  beforeEach(async () => {
    await handle.sql`TRUNCATE item_state`;
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-item-state-"));
    storage = fileStorage(join(dir, "storage"));
    logged = [];
    clock = new Date("2026-11-20T10:00:00.000Z");
    states = start();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await handle?.close();
  });

  const start = (over: Partial<Parameters<typeof createItemStates>[0]> = {}) =>
    createItemStates({
      sql: handle.sql,
      storage,
      spoolDir: join(dir, "spool"),
      log: (message) => logged.push(message),
      now: () => clock,
      ...over,
    });

  const minutes = (n: number) => new Date(Date.UTC(2026, 10, 20, 10, n));
  const byItem = (list: ItemState[]) =>
    list
      .toSorted((a, b) => (a.itemId < b.itemId ? -1 : 1))
      .map(({ itemId, readAt, starredAt, skippedAt }) => ({
        itemId,
        readAt,
        starredAt,
        skippedAt,
      }));
  const shown = async () => byItem(await readItemStates(handle.sql));
  const recorded = async () => byItem(foldItemStates(await readItemStateEvents(storage)));
  const kinds = async () =>
    (await readItemStateEvents(storage))
      .map((event) => `${event.kind} ${event.itemId[0]}`)
      .toSorted();
  const seed = (itemId: string, column: string, at: Date) =>
    handle.sql`
      INSERT INTO item_state (user_id, item_id, ${handle.sql(column)})
      VALUES (${DEFAULT_USER_ID}, ${itemId}, ${at.toISOString()})
    `;

  describe("marking", () => {
    // As the daemon does before it serves.
    beforeEach(() => states.open());

    test("shows at once, reaches storage with the flush, and adds up to the same there", async () => {
      await states.mark(A, { read: true });
      clock = minutes(1);
      await states.mark(A, { starred: true });
      await states.mark(B, { skipped: true });
      const expected = [
        { itemId: A, readAt: minutes(0), starredAt: minutes(1), skippedAt: null },
        { itemId: B, readAt: null, starredAt: null, skippedAt: minutes(1) },
      ];
      expect(await shown()).toEqual(expected);
      expect(await storage.list("events/")).toEqual([]);

      await states.flush();

      expect(await recorded()).toEqual(expected);
      // One object for all of them, and none when there is nothing to write.
      await states.flush();
      expect(await storage.list("events/")).toHaveLength(1);
    });

    test("several marks in one change are recorded each, at one instant", async () => {
      await states.mark(A, { read: true, starred: true, skipped: false });
      await states.flush();
      expect(await kinds()).toEqual(["read a", "star a", "unskip a"]);
      expect(await recorded()).toEqual(await shown());
    });

    test("taking a mark back is recorded too", async () => {
      await states.mark(A, { read: true, starred: true });
      clock = minutes(1);
      await states.mark(A, { read: false });
      await states.flush();
      expect(await shown()).toEqual([
        { itemId: A, readAt: null, starredAt: minutes(0), skippedAt: null },
      ]);
      expect(await recorded()).toEqual(await shown());
    });

    test("a read is carried to the story, one event each, but not to a report already read", async () => {
      await states.mark(B, { read: true });
      clock = minutes(5);
      await states.mark(A, { read: true, starred: true }, [B, C]);
      await states.flush();

      expect(await kinds()).toEqual(["read a", "read b", "read c", "star a"]);
      expect(await shown()).toEqual([
        { itemId: A, readAt: minutes(5), starredAt: minutes(5), skippedAt: null },
        { itemId: B, readAt: minutes(0), starredAt: null, skippedAt: null },
        { itemId: C, readAt: minutes(5), starredAt: null, skippedAt: null },
      ]);
      expect(await recorded()).toEqual(await shown());

      clock = minutes(6);
      await states.mark(A, { read: false }, [B, C]);
      await states.flush();
      expect((await kinds()).filter((kind) => kind.startsWith("unread"))).toEqual([
        "unread a",
        "unread b",
        "unread c",
      ]);
      expect((await shown()).map((state) => state.readAt)).toEqual([null, null, null]);
      expect(await recorded()).toEqual(await shown());
    });

    test("a glance stays one until the article is opened, also after a rebuild", async () => {
      const glances = async () =>
        Object.fromEntries(
          (await readItemStates(handle.sql)).map((state) => [state.itemId[0], state.glanced]),
        );
      await states.mark(C, { read: true });
      // Read before, so a glance at it says nothing new.
      expect(await states.markRead([A, B, C], true, { glanced: true })).toEqual([A, B]);
      clock = minutes(1);
      await states.mark(B, { read: true });
      await states.mark(A, { starred: true });
      expect(await glances()).toEqual({ a: true, b: false, c: false });

      await states.flush();
      await handle.sql`TRUNCATE item_state`;
      await start().open();
      expect(await glances()).toEqual({ a: true, b: false, c: false });

      // Storage without any events takes them from the table.
      storage = fileStorage(join(dir, "another"));
      await start().open();
      expect(
        foldItemStates(await readItemStateEvents(storage)).map(({ itemId, glanced }) => [
          itemId[0],
          glanced,
        ]),
      ).toContainEqual(["a", true]);
    });

    test("opening one report of a story makes the glances at the others reads too", async () => {
      await states.markRead([A, B], true, { glanced: true });
      clock = minutes(1);
      await states.mark(A, { read: true }, [B]);
      const known = await readItemStates(handle.sql);
      expect(known.map(({ glanced, readAt }) => [glanced, readAt])).toEqual([
        [false, minutes(1)],
        [false, minutes(1)],
      ]);
    });

    test("a clock that stepped back does not put a change before the one it undoes", async () => {
      clock = minutes(30);
      await states.mark(A, { read: true });
      clock = minutes(0);
      await states.mark(A, { read: false });
      // Nor after a restart, which knows no more than what is recorded.
      const next = start();
      await next.mark(A, { starred: true });
      await next.mark(A, { starred: false });
      await next.flush();

      expect(await shown()).toEqual([
        { itemId: A, readAt: null, starredAt: null, skippedAt: null },
      ]);
      expect(await recorded()).toEqual(await shown());
    });

    test("nor one that takes back a read made in another report of the story", async () => {
      clock = minutes(30);
      await states.mark(B, { read: true });
      clock = minutes(0);
      await states.mark(A, { read: false }, [B]);
      await states.flush();
      expect((await shown()).map((state) => state.readAt)).toEqual([null, null]);
      expect(await recorded()).toEqual(await shown());
    });

    test("an object is filed under the day it is written, not the day of the mark", async () => {
      await states.mark(A, { read: true });
      clock = new Date("2026-11-22T00:00:00.000Z");
      await states.flush();
      expect(await storage.list("events/dt=2026-11-22/")).toHaveLength(1);
      expect(await storage.list("events/")).toHaveLength(1);
    });

    test("many at once are all recorded", async () => {
      await Promise.all(
        [A, B, C].flatMap((id) => [
          states.mark(id, { read: true }),
          states.mark(id, { starred: true }),
          states.mark(id, { read: false }),
        ]),
      );
      await Promise.all([states.flush(), states.mark(A, { skipped: true }), states.flush()]);
      await states.flush();
      expect(await readItemStateEvents(storage)).toHaveLength(10);
      expect(await recorded()).toEqual(await shown());
    });
  });

  describe("when storage does not answer", () => {
    let down: boolean;
    let flaky: Storage;
    beforeEach(async () => {
      down = false;
      const refuse = () => Promise.reject(new Error("storage is down"));
      flaky = {
        ...storage,
        list: (prefix) => (down ? refuse() : storage.list(prefix)),
        put: (key, data) => (down ? refuse() : storage.put(key, data)),
      };
      states = start({ storage: flaky });
      await states.open();
      down = true;
    });

    test("marking goes on, and what waited is written when it is back", async () => {
      await states.mark(A, { read: true });
      await expect(states.flush()).rejects.toThrow("storage is down");
      await states.mark(B, { starred: true });
      expect((await shown()).map((state) => state.itemId)).toEqual([A, B]);

      down = false;
      await states.flush();
      expect(await recorded()).toEqual(await shown());
    });

    test("a restart in the meantime loses nothing", async () => {
      await states.mark(A, { read: true });
      await expect(states.stop()).rejects.toThrow("storage is down");

      down = false;
      const next = start({ storage: flaky });
      await next.flush();
      expect(await recorded()).toEqual(await shown());
      expect(await shown()).toHaveLength(1);
    });

    test("marks from before there were events are recorded once it is back, not forgotten", async () => {
      await seed(A, "read_at", minutes(-60));
      states = start({ storage: flaky });
      await states.mark(B, { read: true });
      await expect(states.open()).rejects.toThrow("storage is down");

      down = false;
      await states.flush();
      expect(await kinds()).toEqual(["read a", "read b"]);
      expect(await recorded()).toEqual(await shown());
    });

    test("a write that arrived although it was reported as failed changes nothing", async () => {
      down = false;
      let lose = true;
      states = start({
        storage: {
          ...storage,
          put: async (key, data) => {
            await storage.put(key, data);
            if (lose) throw new Error("timed out");
          },
        },
      });
      await states.mark(A, { read: true });
      await expect(states.flush()).rejects.toThrow("timed out");
      lose = false;
      clock = minutes(1);
      await states.mark(A, { read: false });
      await states.flush();

      expect(await storage.list("events/")).toHaveLength(2);
      expect(await recorded()).toEqual(await shown());
    });

    test("nothing is marked on an empty table before it was filled, also not after a restart", async () => {
      down = false;
      await states.open();
      await states.mark(A, { read: true });
      await states.flush();
      await handle.sql`TRUNCATE item_state`;

      down = true;
      const next = start({ storage: flaky });
      await expect(next.open()).rejects.toThrow("storage is down");
      await expect(next.mark(B, { starred: true })).rejects.toBeInstanceOf(NotReadyError);
      await expect(start({ storage: flaky }).mark(B, { starred: true })).rejects.toThrow(
        "storage is down",
      );
      expect(await shown()).toEqual([]);
      down = false;
      await next.mark(B, { starred: true });
      expect((await shown()).map((state) => state.itemId)).toEqual([A, B]);
    });

    test("what a restart takes up is written without another mark", async () => {
      await states.mark(A, { read: true });
      down = false;
      const next = start({ storage: flaky, flushIntervalMs: 5 });
      await next.start();
      await until(async () => (await storage.list("events/")).length > 0);
      await next.stop();
      expect(await recorded()).toEqual(await shown());
    });

    test("the timer tries again by itself", async () => {
      down = false;
      states = start({ storage: flaky, flushIntervalMs: 5 });
      await states.open();
      down = true;
      await states.mark(A, { read: true });
      await until(() => logged.filter((line) => line.includes("storage is down")).length >= 2);
      down = false;
      await until(async () => (await storage.list("events/")).length > 0);
      await states.stop();
      expect(await recorded()).toEqual(await shown());
    });
  });

  describe("without a spool", () => {
    beforeEach(() => {
      states = start({ spooled: false });
    });

    test("a change is in storage when the request is answered, and nothing is left on disk", async () => {
      await states.mark(A, { read: true }, [B]);
      expect(await recorded()).toEqual(await shown());
      expect(await shown()).toHaveLength(2);
      await states.stop();
      expect(await storage.list("events/")).toHaveLength(1);
      expect(await readdir(dir)).toEqual(["storage"]);
    });

    test("marks that an earlier daemon left in its spool are pointed out", async () => {
      const before = start();
      await before.open();
      await before.mark(A, { read: true });
      await states.start();
      expect(logged.join()).toContain("start the daemon once with SPOOL_ENABLED=true");
    });

    test("so are those made with another storage, and how to have them read", async () => {
      await mkdir(join(dir, "spool"));
      await writeFile(join(dir, "spool", "item-state-0123456789ab.jsonl"), "{}\n");
      await states.start();
      expect(logged.join()).toContain("made with another TSUZURI_STORAGE");
      expect(logged.join()).toContain("start the daemon once with SPOOL_ENABLED=true and run");
    });

    test("a directory that cannot be read is pointed out, and no directory is not", async () => {
      await states.start();
      expect(logged).toEqual([]);
      await states.stop();
      // Leads to itself, which also root cannot read.
      await symlink("spool", join(dir, "spool"));
      await start({ spooled: false }).start();
      expect(logged.join()).toContain("cannot tell whether");
    });

    test("so is a file that cannot be read, and the others are looked at all the same", async () => {
      await mkdir(join(dir, "spool"));
      const loop = "item-state-000000000000.jsonl";
      await symlink(loop, join(dir, "spool", loop));
      await symlink("nowhere", join(dir, "spool", "item-state-111111111111.jsonl"));
      await writeFile(join(dir, "spool", "item-state-222222222222.jsonl"), "{}\n");
      await states.start();
      expect(logged).toHaveLength(2);
      expect(logged.join()).toContain(`${loop} holds reads, stars and skips from before`);
      expect(logged.join()).toContain(
        "item-state-222222222222.jsonl holds reads, stars and skips that were made",
      );
    });

    test("a change that storage does not take is refused and not shown", async () => {
      let down = false;
      states = start({
        spooled: false,
        storage: {
          ...storage,
          put: (key, data) =>
            down ? Promise.reject(new Error("storage is down")) : storage.put(key, data),
        },
      });
      await states.mark(A, { read: true });
      down = true;
      await expect(states.mark(B, { read: true })).rejects.toBeInstanceOf(SpoolError);
      expect((await shown()).map((state) => state.itemId)).toEqual([A]);
      down = false;
      await states.mark(B, { read: true });
      expect(await recorded()).toEqual(await shown());
    });

    test("marks from before there were events get there before the first change", async () => {
      await seed(A, "read_at", minutes(-60));
      await states.mark(B, { read: true });
      expect(await kinds()).toEqual(["read a", "read b"]);
      expect(await recorded()).toEqual(await shown());
    });

    test("an empty table is filled before the first change", async () => {
      await states.mark(A, { read: true });
      await handle.sql`TRUNCATE item_state`;
      const next = start({ spooled: false });
      await next.mark(B, { starred: true });
      expect((await shown()).map((state) => state.itemId)).toEqual([A, B]);
    });

    test("a change made during a rebuild is not lost to it", async () => {
      await states.mark(A, { read: true });
      await Promise.all([states.rebuild(), states.mark(B, { read: true }), states.rebuild()]);
      expect((await shown()).map((state) => state.itemId)).toEqual([A, B]);
      expect(await recorded()).toEqual(await shown());
    });
  });

  test("events that storage took but the spool could not let go are not written twice", async () => {
    await states.open();
    await states.mark(A, { read: true });
    // Where the spool writes its new content before it takes the old one's place.
    const [name] = await readdir(join(dir, "spool"));
    const inTheWay = join(dir, "spool", `${name}.tmp`);
    await mkdir(inTheWay);
    await expect(states.flush()).rejects.toBeInstanceOf(SpoolError);
    await expect(states.flush()).rejects.toBeInstanceOf(SpoolError);
    await states.mark(B, { read: true });
    await rm(inTheWay, { recursive: true });

    await states.flush();

    expect(await kinds()).toEqual(["read a", "read b"]);
    expect(await storage.list("events/")).toHaveLength(2);
  });

  test("a restart shows what waited in the spool on top of what was there", async () => {
    await states.open();
    await states.mark(A, { read: true });
    await states.flush();
    await states.mark(A, { starred: true });
    const before = await shown();
    // As if the process had ended before the star was shown.
    await handle.sql`UPDATE item_state SET starred_at = NULL, updated_at = read_at`;
    await start().start();
    expect(await shown()).toEqual(before);
  });

  test("a mark made while a flush is writing goes with the next one", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writing = false;
    states = start({
      storage: {
        ...storage,
        put: async (key, data) => {
          writing = true;
          await gate;
          await storage.put(key, data);
        },
      },
    });
    await states.open();
    await states.mark(A, { read: true });
    const flushing = states.flush();
    await until(() => writing);
    // Does not wait for storage.
    await states.mark(B, { read: true });
    release();
    await flushing;
    expect((await recorded()).map((state) => state.itemId)).toEqual([A]);

    await states.flush();
    expect(await recorded()).toEqual(await shown());
    expect(await readItemStateEvents(storage)).toHaveLength(2);
  });

  describe("when a mark cannot be made", () => {
    test("what the spool does not take is not shown", async () => {
      await states.start();
      await rm(join(dir, "spool"), { recursive: true });
      await writeFile(join(dir, "spool"), "in the way");
      await expect(states.mark(A, { read: true })).rejects.toBeInstanceOf(SpoolError);
      expect(await shown()).toEqual([]);

      await rm(join(dir, "spool"));
      const next = start();
      await next.mark(A, { read: true });
      await next.flush();
      expect(await recorded()).toEqual(await shown());
    });

    test("a spool directory that was removed is made again", async () => {
      await states.open();
      await states.mark(A, { read: true });
      await rm(join(dir, "spool"), { recursive: true });
      await states.mark(B, { read: true });
      await states.flush();
      expect(await recorded()).toEqual(await shown());
      expect(await shown()).toHaveLength(2);
    });

    test("what PostgreSQL does not take is not recorded", async () => {
      await states.open();
      await handle.sql`ALTER TABLE item_state ADD CONSTRAINT refuse CHECK (starred_at IS NULL)`;
      try {
        await expect(states.mark(A, { starred: true })).rejects.toThrow("refuse");
      } finally {
        await handle.sql`ALTER TABLE item_state DROP CONSTRAINT refuse`;
      }
      await states.mark(B, { read: true });
      await states.flush();
      expect(await kinds()).toEqual(["read b"]);
    });

    /** Commits, or does not, and then says that it failed. */
    const failingCommit = (commits: boolean): postgres.Sql =>
      new Proxy(handle.sql, {
        get: (target, key) =>
          key !== "begin"
            ? Reflect.get(target, key)
            : async (work: (tx: postgres.TransactionSql) => Promise<unknown>) => {
                await target.begin(async (tx) => {
                  await work(tx);
                  if (!commits && armed) {
                    armed = false;
                    throw new Error("connection lost");
                  }
                });
                if (commits && armed) {
                  armed = false;
                  throw new Error("connection lost");
                }
              },
      }) as postgres.Sql;
    let armed = false;

    test("one whose commit fails while a flush runs is still shown by the next", async () => {
      await seed(C, "read_at", minutes(-60));
      let fail = () => {};
      const failed = new Promise<void>((resolve) => {
        fail = resolve;
      });
      let recordedNotCommitted = false;
      const slow = new Proxy(handle.sql, {
        get: (target, key) =>
          key !== "begin" || !armed
            ? Reflect.get(target, key)
            : (work: (tx: postgres.TransactionSql) => Promise<unknown>) =>
                target.begin(async (tx) => {
                  armed = false;
                  await work(tx);
                  recordedNotCommitted = true;
                  await failed;
                  throw new Error("connection lost");
                }),
      }) as postgres.Sql;
      // The first flush looks into storage before it takes what is waiting, and
      // gets its answer while the mark is half way.
      let looking = false;
      states = start({
        sql: slow,
        storage: {
          ...storage,
          list: async (prefix) => {
            looking = true;
            await until(() => recordedNotCommitted);
            return storage.list(prefix);
          },
        },
      });
      const flushing = states.flush();
      await until(() => looking);
      armed = true;
      const marking = states.mark(A, { read: true }).catch((error: unknown) => error);
      await until(() => recordedNotCommitted);
      // Time for a flush that does not wait for the mark to take its event.
      await Bun.sleep(50);
      fail();
      expect(await marking).toBeInstanceOf(Error);
      await flushing;
      await states.mark(B, { read: true });
      await states.flush();

      expect((await shown()).map((state) => state.itemId)).toEqual([A, B, C]);
      expect(await recorded()).toEqual(await shown());
    });

    test.each([
      { commits: true, spooled: true },
      { commits: false, spooled: true },
      { commits: true, spooled: false },
      { commits: false, spooled: false },
    ])(
      "one that was recorded but not seen to be committed is shown by the next: %o",
      async ({ commits, spooled }) => {
        await seed(C, "read_at", minutes(-60));
        states = start({ sql: failingCommit(commits), spooled });
        await states.open();
        armed = true;
        await expect(states.mark(A, { read: true })).rejects.toThrow("connection lost");
        clock = minutes(1);
        await states.mark(B, { read: true });
        expect((await shown()).map((state) => state.itemId)).toEqual([A, B, C]);
        await states.flush();
        expect(await recorded()).toEqual(await shown());
      },
    );

    test.each([true, false])(
      "nor does it wait for a next one to be shown, with a spool: %p",
      async (spooled) => {
        await seed(C, "read_at", minutes(-60));
        states = start({ sql: failingCommit(false), spooled, flushIntervalMs: 5 });
        await states.open();
        armed = true;
        await expect(states.mark(A, { read: true })).rejects.toThrow("connection lost");
        while ((await shown()).length < 2) await Bun.sleep(5);
        await states.flush();
        expect(await recorded()).toEqual(await shown());
      },
    );
  });

  describe("the first start", () => {
    test("records the marks made before there were events, with their times, once", async () => {
      await handle.sql`
        INSERT INTO item_state (user_id, item_id, read_at, starred_at, skipped_at) VALUES
          (${DEFAULT_USER_ID}, ${A}, ${minutes(1).toISOString()}, ${minutes(2).toISOString()}, NULL),
          (${DEFAULT_USER_ID}, ${B}, NULL, NULL, ${minutes(3).toISOString()}),
          (${DEFAULT_USER_ID}, ${C}, NULL, NULL, NULL)
      `;
      const before = await shown();

      await states.open();

      expect(await kinds()).toEqual(["read a", "skip b", "star a"]);
      expect(await recorded()).toEqual(before.filter((state) => state.itemId !== C));
      expect(logged).toEqual(["recorded 3 existing reads, stars and skips in storage"]);

      await start().open();
      expect(await storage.list("events/")).toHaveLength(1);
    });

    test("with nothing marked anywhere writes nothing", async () => {
      await states.open();
      expect(await storage.list("")).toEqual([]);
      expect(logged).toEqual([]);
    });
  });

  describe("on an empty database", () => {
    test("everything recorded comes back, also what had not reached storage", async () => {
      await states.mark(A, { read: true });
      await states.flush();
      await states.mark(B, { starred: true });
      const before = await shown();
      await handle.sql`TRUNCATE item_state`;

      const next = start();
      await next.start();
      await next.open();

      expect(await shown()).toEqual(before);
      await next.flush();
      expect(await recorded()).toEqual(before);
    });

    test("an event that cannot be read stops it, and says where", async () => {
      await storage.put("events/dt=2026-11-20/x-item-state.parquet", "not parquet");
      await expect(states.open()).rejects.toThrow(/x-item-state\.parquet/);
      expect(await shown()).toEqual([]);
    });
  });

  describe("rebuild", () => {
    test("shows what the events add up to and nothing else", async () => {
      await states.open();
      await states.mark(A, { read: true, starred: true });
      await states.flush();
      await states.mark(B, { read: true });
      const before = await shown();
      await handle.sql`UPDATE item_state SET read_at = NULL WHERE item_id = ${A}`;
      await handle.sql`DELETE FROM item_state WHERE item_id = ${B}`;
      await seed(C, "read_at", minutes(0));
      // On an item storage has other marks for.
      await handle.sql`UPDATE item_state SET skipped_at = now() WHERE item_id = ${A}`;

      await states.rebuild();

      expect(await shown()).toEqual(before);
      expect(logged).toEqual([
        "dropped 2 reads, stars and skips: in PostgreSQL but not in storage",
      ]);
    });

    test("does not lose a mark made while it reads storage", async () => {
      await states.mark(A, { read: true });
      await states.flush();
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reading = false;
      const next = start({
        storage: {
          ...storage,
          get: async (key) => {
            const bytes = await storage.get(key);
            reading = true;
            await gate;
            return bytes;
          },
        },
      });
      const rebuilding = next.rebuild();
      await until(() => reading);
      await next.mark(B, { read: true });
      const flushing = next.flush();
      release();
      await rebuilding;
      await flushing;
      expect((await shown()).map((state) => state.itemId)).toEqual([A, B]);
      expect(await recorded()).toEqual(await shown());
    });

    test("when an event cannot be read, item_state stays as it was", async () => {
      await states.mark(A, { read: true });
      await states.flush();
      const before = await shown();
      await storage.put("events/dt=2026-11-20/x-item-state.parquet", "not parquet");
      await expect(states.rebuild()).rejects.toThrow(/x-item-state\.parquet/);
      expect(await shown()).toEqual(before);
    });
  });

  test("two storages used from one directory do not take each other's marks", async () => {
    const other = fileStorage(join(dir, "other"));
    const second = start({ storage: other });
    await states.open();
    await second.open();
    await states.mark(A, { read: true });
    await second.mark(B, { starred: true });
    expect(await readdir(join(dir, "spool"))).toHaveLength(2);

    // Left behind, they are at least pointed out.
    await start({ storage: other }).start();
    expect(logged.filter((line) => line.includes("another TSUZURI_STORAGE"))).toHaveLength(1);

    await states.flush();
    await second.flush();
    expect((await readItemStateEvents(storage)).map((event) => event.kind)).toEqual(["read"]);
    expect((await readItemStateEvents(other)).map((event) => event.kind)).toEqual(["star"]);
  });
});

// Polls for at most ~2s so a broken implementation fails instead of hanging.
async function until(condition: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await condition()) return;
    await Bun.sleep(5);
  }
  throw new Error("condition not reached");
}
