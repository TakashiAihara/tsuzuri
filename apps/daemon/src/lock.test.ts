import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDatabase } from "@tsuzuri/db";

import { ifFree, whenFree } from "./lock.ts";

const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

describeIfDb("locks between processes", () => {
  // Two pools stand for two processes.
  let one: ReturnType<typeof createDatabase>;
  let other: ReturnType<typeof createDatabase>;
  beforeAll(() => {
    one = createDatabase({ url: DATABASE_URL as string, max: 3 });
    other = createDatabase({ url: DATABASE_URL as string, max: 3 });
  });
  afterAll(async () => {
    await one?.close();
    await other?.close();
  });

  test("only one has it, and it is free again afterwards, also after a failure", async () => {
    const inside = await ifFree(one.sql, "round", () =>
      ifFree(other.sql, "round", async () => "both"),
    );
    expect(inside).toEqual({ done: true, result: { done: false } });
    await expect(
      ifFree(one.sql, "round", () => Promise.reject(new Error("it failed"))),
    ).rejects.toThrow("it failed");
    expect(await ifFree(other.sql, "round", async () => 1)).toEqual({ done: true, result: 1 });
  });

  test("the different ones do not wait for each other", async () => {
    expect(
      await whenFree(one.sql, "subscriptions", () => whenFree(other.sql, "loader", async () => 1)),
    ).toBe(1);
  });

  test("whoever waits gets its turn", async () => {
    const order: string[] = [];
    const first = whenFree(one.sql, "loader", async () => {
      await Bun.sleep(100);
      order.push("first");
    });
    await Bun.sleep(30);
    await whenFree(other.sql, "loader", async () => order.push("second"));
    await first;
    expect(order).toEqual(["first", "second"]);
  });

  test("waiting can be given up, and leaves nothing behind", async () => {
    const giveUp = new AbortController();
    let began = false;
    await whenFree(one.sql, "loader", async () => {
      const waiting = whenFree(
        other.sql,
        "loader",
        async () => {
          began = true;
        },
        giveUp.signal,
      ).then(
        () => null,
        (error: Error) => error,
      );
      await Bun.sleep(50);
      giveUp.abort();
      expect(await waiting).toBeInstanceOf(Error);
    });
    expect(began).toBe(false);
    expect(await whenFree(other.sql, "loader", async () => 1)).toBe(1);
    await expect(whenFree(other.sql, "loader", async () => 1, giveUp.signal)).rejects.toThrow();
  });

  test.each([
    ["never ends", () => new Promise<void>(() => {})],
    ["ends later", () => Bun.sleep(200)],
    [
      "fails later",
      async () => {
        await Bun.sleep(200);
        throw new Error("too late to matter");
      },
    ],
  ])("losing the connection while the work %s", async (_, work) => {
    // One connection, so that the next transaction is on the one that was lost.
    const pool = createDatabase({ url: DATABASE_URL as string, max: 1 });
    try {
      // Not expect(held).rejects, which waits in a way that keeps the closing of
      // the connection from being noticed.
      const held = ifFree(pool.sql, "collector", work).then(
        () => null,
        (error: Error) => error,
      );
      const [row] = await until(
        () => other.sql<{ pid: number }[]>`
          SELECT pid FROM pg_locks JOIN pg_database ON pg_database.oid = database
          WHERE datname = current_database()
            AND locktype = 'advisory' AND objid = ${0x747a_0001} AND granted
        `,
      );
      await other.sql`SELECT pg_terminate_backend(${row?.pid as number})`;
      expect(await held).toBeInstanceOf(Error);

      // The pool goes on, and what the work does when it ends reaches nobody.
      const undone = pool.sql.begin(async (tx) => {
        await tx`CREATE TABLE lock_test_undone ()`;
        await Bun.sleep(400);
        throw new Error("undo");
      });
      expect(await undone.catch((error: Error) => error.message)).toBe("undo");
      const [left] = await pool.sql`SELECT to_regclass('lock_test_undone') AS name`;
      expect(left?.name).toBeNull();
      expect(await ifFree(pool.sql, "collector", async () => 1)).toEqual({ done: true, result: 1 });
    } finally {
      await pool.close();
    }
  });
});

async function until<T>(query: () => PromiseLike<T[]>): Promise<T[]> {
  for (let i = 0; i < 200; i += 1) {
    const rows = await query();
    if (rows.length > 0) return rows;
    await Bun.sleep(10);
  }
  throw new Error("condition not reached");
}
