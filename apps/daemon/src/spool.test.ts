import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ItemStateEvent } from "@tsuzuri/core";

import { itemStateLine } from "./item-state.ts";
import { createSpool, SpoolError } from "./spool.ts";

const event = (eventId: string): ItemStateEvent => ({
  eventId,
  at: new Date("2026-11-20T03:04:05.678Z"),
  kind: "read",
  userId: "00000000-0000-0000-0000-000000000001",
  itemId: "a".repeat(64),
});

describe("the spool", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-spool-"));
    path = join(dir, "nested", "spool.jsonl");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** What a process started now would find. */
  async function afterRestart(): Promise<string[]> {
    const spool = createSpool(path, itemStateLine);
    await spool.load();
    return spool.pending().map((e) => e.eventId);
  }

  test("an event is there after a restart, exactly as it was", async () => {
    const spool = createSpool(path, itemStateLine);
    await spool.load();
    await spool.append([event("a"), event("b")]);
    await spool.append([event("c")]);
    expect(spool.pending().map((e) => e.eventId)).toEqual(["a", "b", "c"]);

    const next = createSpool(path, itemStateLine);
    await next.load();
    expect(next.pending()).toEqual([event("a"), event("b"), event("c")]);
  });

  test("dropping takes the oldest and leaves the rest, on disk too", async () => {
    const spool = createSpool(path, itemStateLine);
    await spool.load();
    await spool.append([event("a"), event("b"), event("c")]);
    await spool.drop(2);
    await spool.append([event("d")]);
    expect(spool.pending().map((e) => e.eventId)).toEqual(["c", "d"]);
    expect(await afterRestart()).toEqual(["c", "d"]);
    await spool.drop(2);
    expect((await stat(path)).size).toBe(0);
  });

  test("a line cut off by a crash was never confirmed, and does not spoil the next one", async () => {
    const spool = createSpool(path, itemStateLine);
    await spool.load();
    await spool.append([event("a")]);
    await appendFile(path, '{"eventId":"b","at":"2026');

    const next = createSpool(path, itemStateLine);
    await next.load();
    expect(next.pending().map((e) => e.eventId)).toEqual(["a"]);
    await next.append([event("c")]);
    expect(await afterRestart()).toEqual(["a", "c"]);
  });

  test("what an append that failed half way left behind is gone with the next", async () => {
    const spool = createSpool(path, itemStateLine);
    await spool.load();
    await spool.append([event("a")]);
    await appendFile(path, '{"eventId":"half');
    await spool.append([event("b")]);
    expect(await afterRestart()).toEqual(["a", "b"]);
  });

  test("a file that was removed or cut short is written again", async () => {
    const spool = createSpool(path, itemStateLine);
    await spool.load();
    await spool.append([event("a")]);
    await rm(path);
    await spool.append([event("b")]);
    expect(await afterRestart()).toEqual(["a", "b"]);
    await truncate(path, 3);
    await spool.append([event("c")]);
    expect(await afterRestart()).toEqual(["a", "b", "c"]);
  });

  test("a line that is not an event is an error naming the file and the line", async () => {
    const spool = createSpool(path, itemStateLine);
    await spool.load();
    await spool.append([event("a")]);
    await appendFile(path, "{}\n");
    const before = await readFile(path, "utf8");

    const failed = await createSpool(path, itemStateLine)
      .load()
      .catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(SpoolError);
    expect((failed as Error).message).toContain(path);
    expect((failed as Error).message).toContain("line 2");
    expect(await readFile(path, "utf8")).toBe(before);
  });

  test("so is an event that storage would refuse, before it can hold up the others", async () => {
    const spool = createSpool(path, itemStateLine);
    await spool.load();
    await spool.append([{ ...event("a"), itemId: "short" }]);
    await expect(createSpool(path, itemStateLine).load()).rejects.toThrow("line 1");
  });

  test("a directory that cannot be made is found out at load, not at the first event", async () => {
    await writeFile(join(dir, "nested"), "a file is in the way");
    await expect(createSpool(path, itemStateLine).load()).rejects.toBeInstanceOf(SpoolError);
  });
});
