import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldTagging, type Tagging } from "@tsuzuri/core";
import {
  attachModelTags,
  createDatabase,
  DEFAULT_USER_ID,
  listTags,
  lockTags,
  migrate,
  readTagDecisions,
  readTagRejections,
  readTags,
  taggedItemIds,
} from "@tsuzuri/db";
import { writeTags } from "@tsuzuri/db/testing";
import { fileStorage, readTagEvents, type Storage } from "@tsuzuri/store";

import { createTagging, NoSuchTagError, TagNameTakenError, type TagService } from "./tagging.ts";

/**
 * Tags against a real PostgreSQL, a real file store and a real spool. That
 * recording survives what goes wrong in between is the journal's, and tested
 * with reads and stars; what is asked here is what each action means, and that
 * a rebuild shows the same.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const [A, B, C, D] = ["a", "b", "c", "d"].map((letter) => letter.repeat(64)) as [
  string,
  string,
  string,
  string,
];

describeIfDb("tagging", () => {
  let handle: ReturnType<typeof createDatabase>;
  let dir: string;
  let storage: Storage;
  let clock: number;
  let tagging: TagService;

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 4 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
  });
  beforeEach(async () => {
    await handle.sql`TRUNCATE items, item_tags, tags, tag_decisions, tag_rejections CASCADE`;
    // What a model attaches to has to be there; what a person tags need not.
    for (const id of [A, B, C, D]) {
      await handle.sql`
        INSERT INTO items (id, url, canonical_url, published_at, search_text)
        VALUES (${id}, ${`https://e.com/${id}`}, ${`https://e.com/${id}`}, now(), 'x')
      `;
    }
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-tagging-"));
    storage = fileStorage(join(dir, "storage"));
    clock = Date.UTC(2026, 10, 20, 10);
    tagging = start();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await handle?.close();
  });

  const start = (over: Partial<Parameters<typeof createTagging>[0]> = {}) =>
    createTagging({
      sql: handle.sql,
      storage,
      spoolDir: join(dir, "spool"),
      log: () => {},
      now: () => new Date(clock++),
      ...over,
    });

  const sorted = ({ tags, decisions, rejections }: Tagging): Tagging => ({
    tags: tags.toSorted((a, b) => (a.tagId < b.tagId ? -1 : 1)),
    decisions: decisions.toSorted((a, b) =>
      `${a.tagId}${a.itemId}` < `${b.tagId}${b.itemId}` ? -1 : 1,
    ),
    rejections: rejections.toSorted((a, b) => (a.word < b.word ? -1 : 1)),
  });
  const known = async () =>
    sorted({
      tags: await readTags(handle.sql),
      decisions: await readTagDecisions(handle.sql),
      rejections: await readTagRejections(handle.sql),
    });
  /** That storage adds up to what is shown, and that a rebuild therefore shows the same. */
  const expectRecorded = async () => {
    await tagging.flush();
    expect(sorted(foldTagging(await readTagEvents(storage)))).toEqual(await known());
  };

  /** What a reader sees: each tag by name, with the articles that carry it. */
  const shown = async (): Promise<Record<string, string>> => {
    const tags = await listTags(handle.sql, DEFAULT_USER_ID);
    return Object.fromEntries(
      await Promise.all(
        tags.map(async ({ id, name }) => [
          name,
          (await taggedItemIds(handle.sql, DEFAULT_USER_ID, id))
            .map((item) => item[0])
            .toSorted()
            .join(""),
        ]),
      ),
    );
  };
  const idOf = async (name: string) =>
    (await listTags(handle.sql, DEFAULT_USER_ID)).find((tag) => tag.name === name)?.id as string;
  const put = (ids: string[], ...names: string[]) =>
    tagging.tagItems(
      ids,
      names.map((name) => ({ name })),
      [],
    );
  const takeOff = (ids: string[], ...names: string[]) =>
    tagging.tagItems(
      ids,
      [],
      names.map((name) => ({ name })),
    );

  test("a new name makes the tag, and a known one is found however it is written", async () => {
    await tagging.open();
    expect((await put([A], "Query Planners", "rust")).changed).toBe(1);
    await put([B, C], "query-planners", "Ｒｕｓｔ");
    expect(await shown()).toEqual({ "Query Planners": "abc", rust: "abc" });
    await expectRecorded();
  });

  test("without a spool a change is in storage once it is made, or is not made", async () => {
    let isDown = false;
    tagging = start({
      spooled: false,
      storage: {
        ...storage,
        put: (key, data) =>
          isDown ? Promise.reject(new Error("storage is down")) : storage.put(key, data),
      },
    });
    await put([A, B], "x");
    const recorded = async () => sorted(foldTagging(await readTagEvents(storage)));
    expect(await recorded()).toEqual(await known());
    isDown = true;
    await expect(put([C], "x")).rejects.toThrow("storage is down");
    expect(await shown()).toEqual({ x: "ab" });
    isDown = false;
    await Promise.all([tagging.rebuild(), put([C], "x"), tagging.rebuild()]);
    expect(await shown()).toEqual({ x: "abc" });
    expect(await recorded()).toEqual(await known());
  });

  test("only what makes a difference is recorded, and counted", async () => {
    await put([A, B], "x");
    expect(await put([A, B], "x")).toEqual({ op: null, changed: 0 });
    expect((await put([A, B, C, C], "x")).changed).toBe(1);
    expect(await takeOff([D], "x")).toEqual({ op: null, changed: 0 });
    expect(await takeOff([A], "nobody made this")).toEqual({ op: null, changed: 0 });
    expect(await put([], "never made")).toEqual({ op: null, changed: 0 });
    await tagging.flush();
    expect((await readTagEvents(storage)).map((event) => event.kind).toSorted()).toEqual([
      "create_tag",
      "tag",
      "tag",
      "tag",
    ]);
  });

  test("putting on and taking off in one go is one operation", async () => {
    await put([A, B], "old");
    const { op, changed } = await tagging.tagItems([A, B], [{ name: "new" }], [{ name: "old" }]);
    expect(changed).toBe(2);
    expect(await shown()).toEqual({ new: "ab", old: "" });
    await tagging.undo(op as string);
    expect(await shown()).toEqual({ old: "ab" });
    await expectRecorded();
  });

  test("a new name goes with the tag, whatever carries it", async () => {
    await put([A, B], "rust");
    const { op } = await tagging.change(await idOf("rust"), { name: " Rust " });
    expect(await shown()).toEqual({ Rust: "ab" });
    expect(await tagging.change(await idOf("Rust"), { name: "Rust" })).toEqual({
      op: null,
      changed: 0,
    });
    await tagging.undo(op as string);
    expect(await shown()).toEqual({ rust: "ab" });
    await expectRecorded();
  });

  test("two tags cannot go by one name", async () => {
    await put([A], "rust", "go");
    const go = await idOf("go");
    const taken = tagging.change(go, { name: "RUST" });
    await expect(taken).rejects.toBeInstanceOf(TagNameTakenError);
    await expect(taken).rejects.toMatchObject({ by: { id: await idOf("rust"), name: "rust" } });
    await expect(tagging.create("Go")).rejects.toBeInstanceOf(TagNameTakenError);
    expect(await shown()).toEqual({ rust: "a", go: "a" });

    // Nor by undoing.
    const { op } = await tagging.change(go, { name: "golang" });
    await tagging.create("go");
    await expect(tagging.undo(op as string)).rejects.toBeInstanceOf(TagNameTakenError);
    await expectRecorded();
  });

  test("merging leaves one tag on what either was on, and is taken back whole", async () => {
    await put([A, B], "rustlang");
    await put([B, C], "rust");
    await put([D], "rust");
    await takeOff([D], "rust");
    const { op, changed } = await tagging.merge(await idOf("rustlang"), await idOf("rust"));
    expect(changed).toBe(2);
    expect(await shown()).toEqual({ rust: "abc" });
    await expectRecorded();

    const undone = await tagging.undo(op as string);
    expect(await shown()).toEqual({ rustlang: "ab", rust: "bc" });
    // And again, which is what undoing the undoing is.
    await tagging.undo(undone.op as string);
    expect(await shown()).toEqual({ rust: "abc" });
    await expectRecorded();
  });

  test("deleting takes a tag off everything, and undoing puts it back on the same", async () => {
    await put([A, B], "x");
    const x = await idOf("x");
    const { op, changed } = await tagging.remove(x);
    expect(changed).toBe(2);
    expect(await shown()).toEqual({});
    await expect(tagging.remove(x)).rejects.toBeInstanceOf(NoSuchTagError);
    await expect(tagging.tagItems([A], [{ id: x }], [])).rejects.toBeInstanceOf(NoSuchTagError);

    expect((await tagging.undo(op as string)).changed).toBe(2);
    expect(await shown()).toEqual({ x: "ab" });
    await expectRecorded();
  });

  test("a name that was deleted makes a new tag, on nothing the old one was on", async () => {
    await put([A, B], "x");
    await tagging.remove(await idOf("x"));
    await put([C], "x");
    expect(await shown()).toEqual({ x: "c" });
    await expectRecorded();
  });

  test("undoing leaves alone what was changed since", async () => {
    const { op } = await put([A, B, C], "x");
    await takeOff([A], "x");
    await put([A], "x");
    await tagging.undo(op as string);
    // The tag was made by what is undone, and is used by something else now.
    expect(await shown()).toEqual({ x: "a" });
    expect(await tagging.undo(op as string)).toEqual({ op: null, changed: 0 });
    expect(await tagging.undo(crypto.randomUUID())).toEqual({ op: null, changed: 0 });
    await expectRecorded();
  });

  test("undoing the first use of a name takes the tag away with it", async () => {
    const { op } = await put([A], "typo");
    await tagging.undo(op as string);
    expect(await shown()).toEqual({});
    await expectRecorded();
  });

  describe("with a model at work", () => {
    let rust: string;
    beforeEach(async () => {
      ({ id: rust } = await tagging.create("rust", true));
      for (const id of [A, B]) await attachModelTags(handle.sql, id, ["rust"]);
    });

    test("taking off what it attached holds, also when it says so again", async () => {
      const { op } = await takeOff([A], "rust");
      await attachModelTags(handle.sql, A, ["rust"]);
      expect(await shown()).toEqual({ rust: "b" });
      // Undoing leaves no decision, and not the decision that it is there.
      await tagging.undo(op as string);
      expect(await shown()).toEqual({ rust: "ab" });
      expect((await known()).decisions.map((state) => state.value)).toEqual([null]);
      await expectRecorded();
    });

    test("merging takes along what it attached", async () => {
      await put([C], "Rust language");
      await tagging.merge(rust, await idOf("Rust language"));
      expect(await shown()).toEqual({ "Rust language": "abc" });
      await expectRecorded();
    });

    test("what a person puts on is theirs, also where a model had it", async () => {
      expect((await put([A, C], "rust")).changed).toBe(2);
      await put([A, B], "rustlang");
      await tagging.merge(await idOf("rustlang"), rust);
      expect(await shown()).toEqual({ rust: "abc" });
      await tagging.flush();
      // A new database: what models said is not in storage yet, and gone.
      await handle.sql`TRUNCATE tags, tag_decisions, item_tags`;
      await start().rebuild();
      expect(await shown()).toEqual({ rust: "abc" });
    });

    test("a tag that was taken off does not come back under the name it was merged into", async () => {
      await tagging.create("Rust lang", true);
      await takeOff([A], "rust");
      const { op } = await tagging.merge(rust, await idOf("Rust lang"));
      await attachModelTags(handle.sql, A, ["rust", "rust-lang"]);
      expect(await shown()).toEqual({ "Rust lang": "b" });
      await tagging.undo(op as string);
      expect((await shown()).rust).toBe("b");
      await expectRecorded();
    });

    test("one it attaches while a merge is at work is not lost with the old name", async () => {
      const { id } = await tagging.create("new", true);
      const other = handle.sql.begin(async (tx) => {
        await lockTags(tx);
        await Bun.sleep(50);
      });
      const merging = tagging.merge(rust, id);
      const attaching = attachModelTags(handle.sql, C, ["rust"]);
      await Promise.all([other, merging, attaching]);
      expect(await shown()).toEqual({ new: "abc" });
    });

    test("approving a suggestion makes a tag it may use, or lets it use the one there is", async () => {
      await tagging.approve("wasm");
      await tagging.create("Zig");
      await tagging.approve("zig");
      expect(await tagging.approve("rust")).toEqual({ op: null, changed: 0 });
      const tags = await listTags(handle.sql, DEFAULT_USER_ID);
      expect(tags.map(({ name, byModel }) => [name, byModel])).toEqual([
        ["rust", true],
        ["wasm", true],
        ["Zig", true],
      ]);
      await expectRecorded();
    });

    test("undoing an approval takes the tag off what the model put it on, and once more puts it back", async () => {
      const { op } = await tagging.approve("wasm");
      await attachModelTags(handle.sql, A, ["rust", "wasm"]);
      const undone = await tagging.undo(op as string);
      expect(undone.changed).toBe(1);
      expect(await shown()).toEqual({ rust: "ab" });
      await tagging.undo(undone.op as string);
      expect(await shown()).toEqual({ rust: "ab", wasm: "a" });
      await expectRecorded();
    });
  });

  test("a rejected word is recorded once, and is still rejected after a rebuild", async () => {
    expect((await tagging.reject("crypto")).op).not.toBeNull();
    expect(await tagging.reject("crypto")).toEqual({ op: null, changed: 0 });
    expect(await tagging.reject("Ｃrypto")).toEqual({ op: null, changed: 0 });
    await tagging.approve("crypto");
    await expectRecorded();
    expect(await readTagEvents(storage)).toHaveLength(2);

    await handle.sql`TRUNCATE tags, tag_decisions, tag_rejections`;
    tagging = start();
    await tagging.open();
    expect((await readTagRejections(handle.sql)).map(({ word }) => word)).toEqual(["crypto"]);
    expect(Object.keys(await shown())).toEqual(["crypto"]);
  });

  /** What migration 0014 makes of a suggestion that was rejected before it. */
  const rejectedBefore = (word: string) => handle.sql`
    INSERT INTO tag_rejections (user_id, word, changed_at, op, recorded)
    VALUES (${DEFAULT_USER_ID}, ${word}, '2026-11-01', 'before-events', false)
  `;

  for (const spooled of [true, false]) {
    test(`words rejected before that was an event are recorded, with other events there or not (${spooled ? "with" : "without"} a spool)`, async () => {
      for (const others of [false, true]) {
        await rejectedBefore(others ? "second" : "first");
        tagging = start({ spooled });
        await tagging.open();
        await expectRecorded();
        // Opening again, here and in the next process, has nothing left to do.
        const events = (await readTagEvents(storage)).length;
        await tagging.open();
        tagging = start({ spooled });
        await tagging.open();
        await expectRecorded();
        expect(await readTagEvents(storage)).toHaveLength(events);
      }
      expect((await known()).rejections.map(({ word, at }) => [word, at.toISOString()])).toEqual([
        ["first", "2026-11-01T00:00:00.000Z"],
        ["second", "2026-11-01T00:00:00.000Z"],
      ]);
    });
  }

  test("a rebuild before they are recorded does not lose them", async () => {
    await put([A], "x");
    await tagging.flush();
    await rejectedBefore("crypto");
    tagging = start();
    await tagging.rebuild();
    expect((await readTagRejections(handle.sql)).map(({ word }) => word)).toEqual(["crypto"]);
    await expectRecorded();
  });

  test("tags from before there were events are recorded, and the same after a rebuild", async () => {
    const { kept = "", replacement = "" } = await writeTags(handle.sql, [
      { name: "kept", byModel: true },
      { name: "replacement" },
    ]);
    await writeTags(handle.sql, [{ name: "merged", deleted: { mergedInto: replacement } }]);
    await handle.sql`
      INSERT INTO tag_decisions (user_id, tag_id, item_id, decision, changed_at, op)
      VALUES (${DEFAULT_USER_ID}, ${kept}, ${A}, 'on', '2026-11-01', 'before-events'),
             (${DEFAULT_USER_ID}, ${kept}, ${B}, 'off', '2026-11-01', 'before-events')
    `;
    await tagging.open();
    await tagging.flush();
    const values = async () => {
      const { tags, decisions } = await known();
      return [tags.map((state) => state.value), decisions.map((state) => state.value)];
    };
    const before = await values();
    await handle.sql`TRUNCATE tags, tag_decisions`;
    await start().rebuild();
    expect(await values()).toEqual(before);
    expect(await shown()).toEqual({ kept: "a", replacement: "" });
  });

  test("what those were before can still be taken back when storage was away at first", async () => {
    const { x = "" } = await writeTags(handle.sql, [{ name: "x" }]);
    await handle.sql`
      INSERT INTO tag_decisions (user_id, tag_id, item_id, decision, changed_at, op)
      VALUES (${DEFAULT_USER_ID}, ${x}, ${A}, 'on', '2026-11-01', 'before-events')
    `;
    // Before open(), which is what fails while storage is away.
    const renamed = await tagging.change(x, { name: "y" });
    const off = await takeOff([A], "y");
    await tagging.flush();
    await handle.sql`TRUNCATE tags, tag_decisions`;
    tagging = start();
    await tagging.rebuild();
    expect(await shown()).toEqual({ y: "" });
    await tagging.undo(off.op as string);
    await tagging.undo(renamed.op as string);
    expect(await shown()).toEqual({ x: "a" });
  });

  test("an empty database is filled from storage before anything is changed", async () => {
    await put([A, B], "x");
    await tagging.flush();
    await handle.sql`TRUNCATE tags, tag_decisions`;
    tagging = start();
    await tagging.open();
    await put([C], "X");
    expect(await shown()).toEqual({ x: "abc" });
    await expectRecorded();
  });

  test("whatever is done in whatever order, a rebuild shows the same, and undoing goes back", async () => {
    // Its own generator, so that a failure can be run again.
    let seed = 20261231;
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const names = ["one", "two", "three", "four"];
    const pick = <T>(list: readonly T[]) => list[random(list.length)] as T;
    const some = () => [A, B, C, D].filter(() => random(2) === 0);
    await tagging.create("one", true);
    for (const id of [A, B]) await attachModelTags(handle.sql, id, ["one"]);

    for (let step = 0; step < 120; step += 1) {
      const before = await shown();
      const live = Object.keys(before);
      const act = async () => {
        switch (random(6)) {
          case 0:
            return takeOff(some(), pick(names));
          case 1:
            return live.length > 0 ? tagging.remove(await idOf(pick(live))) : null;
          case 2: {
            const [from, into] = [pick(live), pick(live)];
            return from === into ? null : tagging.merge(await idOf(from), await idOf(into));
          }
          case 3:
            return live.length > 0
              ? tagging.change(await idOf(pick(live)), { name: pick(names) })
              : null;
          default:
            return put(some(), pick(names));
        }
      };
      const done = await act().catch((error: unknown) => {
        if (error instanceof TagNameTakenError) return null;
        throw error;
      });
      if (done === null || done.op === null) {
        expect(await shown()).toEqual(before);
        continue;
      }
      if (random(3) === 0) {
        await tagging.undo(done.op);
        expect(await shown()).toEqual(before);
      }
    }
    const last = await shown();
    await expectRecorded();
    await tagging.rebuild();
    expect(await shown()).toEqual(last);
  });
});
