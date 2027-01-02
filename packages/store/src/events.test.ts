import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ItemStateEvent, Subscription, SubscriptionEvent, TagEvent } from "@tsuzuri/core";

import {
  appendItemStateEvents,
  appendSubscriptionEvents,
  appendTagEvents,
  EVENT_SCHEMA,
  hasItemStateEvents,
  hasTagEvents,
  readItemStateEvents,
  readSubscriptionEvents,
  readTagEvents,
} from "./events.ts";
import { readParquet, writeParquet } from "./parquet.ts";
import { fileStorage, type Storage } from "./storage.ts";

const USER = "00000000-0000-0000-0000-000000000001";
const ID = "11111111-1111-4111-8111-111111111111";
const AT = new Date("2026-11-20T03:04:05.678Z");

const subscription: Subscription = {
  id: ID,
  userId: USER,
  kind: "feed",
  url: "https://a.example/feed.xml",
  config: { nested: { list: [1, "二", null] } },
  title: "技術ブログ",
  siteUrl: "https://a.example/",
  fetchIntervalSeconds: 900,
  disabled: true,
  labels: ["技術", "news"].sort(),
  createdAt: new Date("2026-11-01T00:00:00.001Z"),
};
const subscribe: SubscriptionEvent = {
  eventId: "e1",
  at: AT,
  kind: "subscribe",
  subscription,
};
const unsubscribe: SubscriptionEvent = {
  eventId: "e2",
  at: AT,
  kind: "unsubscribe",
  subscriptionId: ID,
  userId: USER,
};

describe("subscription events in storage", () => {
  let dir: string;
  let storage: Storage;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-events-"));
    storage = fileStorage(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const row = (extra: Record<string, unknown>) => ({
    event_id: "x",
    kind: "unsubscribe",
    user_id: USER,
    at: AT,
    source_id: ID,
    schema_version: 1,
    ...extra,
  });
  const put = (rows: Record<string, unknown>[]) =>
    storage.put("events/dt=2026-11-20/x.parquet", writeParquet(rows, EVENT_SCHEMA));

  test("come back as they were written, across objects", async () => {
    const update: SubscriptionEvent = {
      ...subscribe,
      eventId: "e3",
      kind: "update_subscription",
      subscription: { ...subscription, title: null, siteUrl: null, labels: [] },
    };
    await appendSubscriptionEvents(storage, [subscribe, update]);
    await appendSubscriptionEvents(storage, [unsubscribe]);

    const read = await readSubscriptionEvents(storage);

    expect(read.toSorted((a, b) => (a.eventId < b.eventId ? -1 : 1))).toEqual([
      subscribe,
      unsubscribe,
      update,
    ]);
  });

  test("one batch is one object, under the day of the change", async () => {
    const key = await appendSubscriptionEvents(storage, [subscribe, unsubscribe]);
    expect(key).toMatch(/^events\/dt=2026-11-20\/20261120T030405Z-[0-9a-f]{8}\.parquet$/);
    expect(await storage.list("events/")).toEqual([key]);
  });

  test("two batches in the same second do not overwrite each other", async () => {
    await appendSubscriptionEvents(storage, [subscribe]);
    await appendSubscriptionEvents(storage, [unsubscribe]);
    expect(await storage.list("events/")).toHaveLength(2);
  });

  test("the columns are the published ones", async () => {
    const key = await appendSubscriptionEvents(storage, [subscribe]);
    const [row] = await readParquet((await storage.get(key)) as Uint8Array);
    expect(Object.keys(row as object).sort()).toEqual(Object.keys(EVENT_SCHEMA).sort());
    expect(row).toMatchObject({
      event_id: "e1",
      kind: "subscribe",
      user_id: USER,
      source_id: ID,
      schema_version: 1,
    });
    expect(JSON.parse(row?.payload as string)).toEqual({
      url: "https://a.example/feed.xml",
      kind: "feed",
      config: { nested: { list: [1, "二", null] } },
      title: "技術ブログ",
      site_url: "https://a.example/",
      fetch_interval_seconds: 900,
      disabled: true,
      labels: ["news", "技術"],
      created_at: "2026-11-01T00:00:00.001Z",
    });
  });

  test("what could not be read back is not written", async () => {
    const bad = { ...subscribe, subscription: { ...subscription, id: "not-a-uuid" } };
    await expect(appendSubscriptionEvents(storage, [subscribe, bad])).rejects.toThrow();
    expect(await storage.list("events/")).toEqual([]);
  });

  test("labels are read in their stored form, whoever wrote them", async () => {
    const payload = JSON.stringify({
      url: subscription.url,
      kind: "feed",
      config: {},
      title: null,
      site_url: null,
      fetch_interval_seconds: 900,
      disabled: false,
      labels: ["b", " a  c ", "b"],
      created_at: "2026-11-01T00:00:00.000Z",
    });
    await put([row({ kind: "subscribe", payload })]);
    expect(await readSubscriptionEvents(storage)).toMatchObject([
      { subscription: { labels: ["a c", "b"] } },
    ]);
  });

  test("with nothing in storage there are none", async () => {
    expect(await readSubscriptionEvents(storage)).toEqual([]);
  });

  test("events of other kinds in the same table are passed over", async () => {
    await put([row({ kind: "read", item_id: "i", source_id: null }), row({ event_id: "mine" })]);
    expect((await readSubscriptionEvents(storage)).map((event) => event.eventId)).toEqual(["mine"]);
  });

  // Left out silently, each of these would change the list without a word.
  for (const [name, bad] of [
    ["a payload that is not JSON", { kind: "subscribe", payload: "{" }],
    ["a payload without a url", { kind: "subscribe", payload: "{}" }],
    ["no payload", { kind: "subscribe" }],
    ["a source_id that is not a uuid", { source_id: "nope" }],
    ["no time", { at: null }],
    ["a schema version this build does not know", { schema_version: 2 }],
  ] as const) {
    test(`${name} is an error naming the object`, async () => {
      await put([row({}), row(bad)]);
      await expect(readSubscriptionEvents(storage)).rejects.toThrow(
        /events\/dt=2026-11-20\/x\.parquet/,
      );
    });
  }

  test("an object that is not Parquet is an error naming it", async () => {
    await storage.put("events/dt=2026-11-20/broken.parquet", "not parquet");
    await expect(readSubscriptionEvents(storage)).rejects.toThrow(/broken\.parquet/);
  });
});

describe("item-state events in storage", () => {
  const ITEM = "a".repeat(64);
  const WRITTEN = new Date("2026-11-22T08:09:10.111Z");
  const read: ItemStateEvent = {
    eventId: "e1",
    at: AT,
    kind: "read",
    userId: USER,
    itemId: ITEM,
  };
  const unstar: ItemStateEvent = { ...read, eventId: "e2", kind: "unstar" };

  let dir: string;
  let storage: Storage;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-events-"));
    storage = fileStorage(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("come back as they were written, across objects", async () => {
    expect(await hasItemStateEvents(storage)).toBe(false);
    await appendItemStateEvents(storage, [read], WRITTEN);
    await appendItemStateEvents(storage, [unstar], WRITTEN);
    expect(await hasItemStateEvents(storage)).toBe(true);
    expect(
      (await readItemStateEvents(storage)).toSorted((a, b) => (a.eventId < b.eventId ? -1 : 1)),
    ).toEqual([read, unstar]);
  });

  test("one batch is one object, under the day it was written", async () => {
    const key = await appendItemStateEvents(storage, [read, unstar], WRITTEN);
    expect(key).toMatch(
      /^events\/dt=2026-11-22\/20261122T080910Z-[0-9a-f]{8}-item-state\.parquet$/,
    );
    expect(await storage.list("events/")).toEqual([key]);
    const [row] = await readParquet((await storage.get(key)) as Uint8Array);
    expect(row).toEqual({
      event_id: "e1",
      kind: "read",
      user_id: USER,
      at: AT,
      item_id: ITEM,
      source_id: null,
      tag: null,
      payload: null,
      schema_version: 1,
    });
  });

  test("a glance says so, and is a plain read to whoever does not look", async () => {
    const glance: ItemStateEvent = { ...read, glanced: true };
    const key = await appendItemStateEvents(storage, [glance], WRITTEN);
    expect(await readItemStateEvents(storage)).toEqual([glance]);
    const [row] = await readParquet((await storage.get(key)) as Uint8Array);
    expect(row).toMatchObject({ kind: "read", payload: '{"glanced":true}' });
  });

  test("neither reader opens the other's objects", async () => {
    await appendItemStateEvents(storage, [read], WRITTEN);
    await appendSubscriptionEvents(storage, [subscribe]);
    const opened: string[] = [];
    const watched: Storage = {
      ...storage,
      get: (key) => {
        opened.push(key);
        return storage.get(key);
      },
    };

    expect(await readSubscriptionEvents(watched)).toEqual([subscribe]);
    expect(opened).toHaveLength(1);
    expect(await readItemStateEvents(watched)).toEqual([read]);
    expect(opened).toHaveLength(2);
    expect(await hasItemStateEvents(watched)).toBe(true);
    expect(opened).toHaveLength(2);
  });

  test("what could not be read back is not written", async () => {
    await expect(
      appendItemStateEvents(storage, [read, { ...read, itemId: "short" }], WRITTEN),
    ).rejects.toThrow();
    expect(await storage.list("events/")).toEqual([]);
  });

  for (const [name, bad] of [
    ["another kind of event", { kind: "subscribe" }],
    ["an item id that is not one", { item_id: "x" }],
    ["no item", { item_id: null }],
    ["no time", { at: null }],
    ["a payload that is no object", { payload: "1" }],
    ["a schema version this build does not know", { schema_version: 2 }],
  ] as const) {
    test(`${name} is an error naming the object`, async () => {
      const key = "events/dt=2026-11-20/x-item-state.parquet";
      const row = {
        event_id: "x",
        kind: "read",
        user_id: USER,
        at: AT,
        item_id: ITEM,
        schema_version: 1,
      };
      await storage.put(key, writeParquet([row, { ...row, ...bad }], EVENT_SCHEMA));
      await expect(readItemStateEvents(storage)).rejects.toThrow(/x-item-state\.parquet/);
    });
  }
});

describe("tag events in storage", () => {
  let dir: string;
  let storage: Storage;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tsuzuri-tag-events-"));
    storage = fileStorage(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const TAG = "22222222-2222-4222-8222-222222222222";
  const common = { at: AT, userId: USER, op: "op-1", tagId: TAG };
  const tag = { name: "生成 AI", byModel: false, createdAt: new Date("2026-11-01T00:00:00.001Z") };
  const events: [TagEvent, ...TagEvent[]] = [
    { ...common, eventId: "e1", kind: "create_tag", tag },
    { ...common, eventId: "e2", kind: "tag", itemId: "a".repeat(64) },
    { ...common, eventId: "e3", kind: "untag", itemId: "b".repeat(64) },
    { ...common, eventId: "e4", kind: "clear_tag", itemId: "c".repeat(64) },
    { ...common, eventId: "e5", kind: "update_tag", tag: { ...tag, byModel: true } },
    { ...common, eventId: "e6", kind: "delete_tag", mergedInto: null },
    { ...common, eventId: "e7", kind: "delete_tag", mergedInto: ID },
    { eventId: "e8", at: AT, userId: USER, op: "op-1", kind: "reject_tag", word: "暗号 資産" },
  ];

  test("come back as they were written, from an object of their own", async () => {
    expect(await hasTagEvents(storage)).toBe(false);
    const key = await appendTagEvents(storage, events, new Date("2026-11-21T00:00:00Z"));
    expect(key).toMatch(/^events\/dt=2026-11-21\/20261121T000000Z-[0-9a-f]{8}-tags\.parquet$/);
    expect(await hasTagEvents(storage)).toBe(true);
    expect(await readTagEvents(storage)).toEqual(events);
  });

  test("the columns are the published ones", async () => {
    const key = await appendTagEvents(storage, events, AT);
    const rows = await readParquet((await storage.get(key)) as Uint8Array);
    expect(Object.keys(rows[0] as object).sort()).toEqual(Object.keys(EVENT_SCHEMA).sort());
    expect(rows[0]).toMatchObject({ kind: "create_tag", tag: TAG, item_id: null, user_id: USER });
    expect(JSON.parse(rows[0]?.payload as string)).toEqual({
      op: "op-1",
      name: "生成 AI",
      by_model: false,
      created_at: "2026-11-01T00:00:00.001Z",
    });
    expect(rows[1]).toMatchObject({ kind: "tag", tag: TAG, item_id: "a".repeat(64) });
    expect(JSON.parse(rows[1]?.payload as string)).toEqual({ op: "op-1" });
    expect(JSON.parse(rows[6]?.payload as string)).toEqual({ op: "op-1", merged_into: ID });
    expect(rows[7]).toMatchObject({ kind: "reject_tag", tag: null, item_id: null });
    expect(JSON.parse(rows[7]?.payload as string)).toEqual({ op: "op-1", word: "暗号 資産" });
  });

  test("neither of the other readers opens the object", async () => {
    await storage.put("events/dt=2026-11-20/x-tags.parquet", "not parquet");
    expect(await readSubscriptionEvents(storage)).toEqual([]);
    expect(await readItemStateEvents(storage)).toEqual([]);
    await expect(readTagEvents(storage)).rejects.toThrow(/x-tags\.parquet/);
  });

  test("one that no reader would take is not written", async () => {
    const bad = { ...common, eventId: "e", kind: "tag", itemId: "short" } as TagEvent;
    await expect(appendTagEvents(storage, [bad], AT)).rejects.toThrow();
    expect(await storage.list("events/")).toEqual([]);
  });
});
