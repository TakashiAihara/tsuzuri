import {
  ITEM_STATE_KINDS,
  type ItemStateEvent,
  normalizeLabels,
  type Subscription,
  type SubscriptionEvent,
  sourceKindSchema,
  TAG_ITEM_KINDS,
  type Tag,
  type TagEvent,
} from "@tsuzuri/core";
import { z } from "zod";

import { readParquet, type Schema, writeParquet } from "./parquet.ts";
import type { Storage } from "./storage.ts";

/**
 * Version of the event schema written to events/*.parquet. Bump it when the
 * columns, or what a payload means, change.
 */
export const EVENT_SCHEMA_VERSION = 1;

/**
 * One table for every kind of event (docs/parquet-schema.md), so that what a
 * person did is one ordered record. Which columns are filled depends on
 * `kind`: subscription events use `source_id` and `payload`, item-state events
 * `item_id`, with a `payload` only for a glance, and tag events `tag` and `payload`, with `item_id` when they are
 * about the tag on one item, and without `tag` when they are about a word.
 */
export const EVENT_SCHEMA: Schema = {
  event_id: "STRING",
  kind: "STRING",
  user_id: "STRING",
  at: "TIMESTAMP",
  item_id: "STRING",
  source_id: "STRING",
  tag: "STRING",
  // JSON in a STRING column, like `raw` in the item schema.
  payload: "STRING",
  schema_version: "INT32",
};

const EVENTS_PREFIX = "events/";
/**
 * How the name of an object with item-state events ends. They are in no other
 * object, and nothing else is in theirs, so a reader of one kind does not open
 * the other's: reading a hundred articles must not slow down every start of
 * `tsuzuri collect`, which only wants the subscriptions.
 */
const ITEM_STATE_SUFFIX = "-item-state.parquet";
/** The same for tag events: tagging five thousand articles is five thousand rows. */
const TAGS_SUFFIX = "-tags.parquet";
/** Objects read at once. Each is small; the round trips are what adds up on S3. */
const READ_CONCURRENCY = 16;

const SUBSCRIPTION_KINDS: ReadonlySet<unknown> = new Set([
  "subscribe",
  "unsubscribe",
  "update_subscription",
]);

/**
 * A subscription in a payload, minus the ids, which are columns.
 *
 * `config` is whatever the implementation of `kind` wants, so a new kind of
 * subscription needs no change here. A field added later must get a default:
 * the events written before it stay in storage.
 */
const payloadSchema = z.object({
  url: z.string(),
  kind: sourceKindSchema,
  config: z.record(z.string(), z.unknown()),
  title: z.string().nullable(),
  site_url: z.string().nullable(),
  fetch_interval_seconds: z.number().int(),
  disabled: z.boolean(),
  labels: z.array(z.string()),
  created_at: z.iso.datetime(),
});

const commonSchema = z.object({
  schema_version: z.literal(EVENT_SCHEMA_VERSION),
  event_id: z.string().min(1),
  // guid, not uuid: PostgreSQL takes ids that are no RFC 9562 version, and the
  // built-in user's is one of them.
  user_id: z.guid(),
  at: z.date(),
});
const subscriptionRowSchema = commonSchema.extend({ source_id: z.guid() });
const itemIdSchema = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters");
const itemStateRowSchema = commonSchema.extend({
  kind: z.enum(ITEM_STATE_KINDS),
  item_id: itemIdSchema,
  payload: z.string().nullish(),
});
const itemStatePayloadSchema = z.object({ glanced: z.boolean().default(false) });

const tagCommonSchema = commonSchema.extend({ payload: z.string() });
const tagRowSchema = tagCommonSchema.extend({ tag: z.guid() });
const tagItemKindSchema = z.enum(TAG_ITEM_KINDS);
const tagPayloadSchema = z.object({ op: z.string().min(1) });
const tagBodyPayloadSchema = tagPayloadSchema.extend({
  name: z.string().min(1),
  by_model: z.boolean(),
  created_at: z.iso.datetime(),
});
const tagDeletedPayloadSchema = tagPayloadSchema.extend({ merged_into: z.guid().nullable() });
const tagRejectedPayloadSchema = tagPayloadSchema.extend({ word: z.string().min(1) });

function toSubscriptionRow(event: SubscriptionEvent): Record<string, unknown> {
  const common = {
    event_id: event.eventId,
    kind: event.kind,
    at: event.at,
    schema_version: EVENT_SCHEMA_VERSION,
  };
  if (event.kind === "unsubscribe") {
    return { ...common, user_id: event.userId, source_id: event.subscriptionId };
  }
  const { subscription } = event;
  const payload: z.input<typeof payloadSchema> = {
    url: subscription.url,
    kind: subscription.kind,
    config: subscription.config,
    title: subscription.title,
    site_url: subscription.siteUrl,
    fetch_interval_seconds: subscription.fetchIntervalSeconds,
    disabled: subscription.disabled,
    labels: subscription.labels,
    created_at: subscription.createdAt.toISOString(),
  };
  return {
    ...common,
    user_id: subscription.userId,
    source_id: subscription.id,
    payload: JSON.stringify(payload),
  };
}

function fromSubscriptionRow(raw: Record<string, unknown>): SubscriptionEvent {
  const row = subscriptionRowSchema.parse(raw);
  const common = { eventId: row.event_id, at: row.at };
  if (raw.kind === "unsubscribe") {
    return {
      ...common,
      kind: "unsubscribe",
      subscriptionId: row.source_id,
      userId: row.user_id,
    };
  }
  const payload = payloadSchema.parse(JSON.parse(z.string().parse(raw.payload)));
  const subscription: Subscription = {
    id: row.source_id,
    userId: row.user_id,
    kind: payload.kind,
    url: payload.url,
    config: payload.config,
    title: payload.title,
    siteUrl: payload.site_url,
    fetchIntervalSeconds: payload.fetch_interval_seconds,
    disabled: payload.disabled,
    labels: normalizeLabels(payload.labels),
    createdAt: new Date(payload.created_at),
  };
  return { ...common, kind: raw.kind as "subscribe" | "update_subscription", subscription };
}

function toItemStateRow(event: ItemStateEvent): Record<string, unknown> {
  return {
    event_id: event.eventId,
    kind: event.kind,
    user_id: event.userId,
    at: event.at,
    item_id: event.itemId,
    ...(event.glanced ? { payload: JSON.stringify({ glanced: true }) } : {}),
    schema_version: EVENT_SCHEMA_VERSION,
  };
}

function fromItemStateRow(raw: Record<string, unknown>): ItemStateEvent {
  const row = itemStateRowSchema.parse(raw);
  const { glanced } = itemStatePayloadSchema.parse(JSON.parse(row.payload ?? "{}"));
  return {
    eventId: row.event_id,
    at: row.at,
    kind: row.kind,
    userId: row.user_id,
    itemId: row.item_id,
    ...(glanced ? { glanced } : {}),
  };
}

function toTagRow(event: TagEvent): Record<string, unknown> {
  const { op } = event;
  const row = {
    event_id: event.eventId,
    kind: event.kind,
    user_id: event.userId,
    at: event.at,
    ...("tagId" in event ? { tag: event.tagId } : {}),
    schema_version: EVENT_SCHEMA_VERSION,
  };
  const withPayload = (payload: object, itemId?: string) => ({
    ...row,
    ...(itemId === undefined ? {} : { item_id: itemId }),
    payload: JSON.stringify(payload),
  });
  switch (event.kind) {
    case "create_tag":
    case "update_tag": {
      const { name, byModel, createdAt } = event.tag;
      return withPayload({ op, name, by_model: byModel, created_at: createdAt.toISOString() });
    }
    case "delete_tag":
      return withPayload({ op, merged_into: event.mergedInto });
    case "reject_tag":
      return withPayload({ op, word: event.word });
    default:
      return withPayload({ op }, event.itemId);
  }
}

function fromTagRow(raw: Record<string, unknown>): TagEvent {
  const row = tagCommonSchema.parse(raw);
  const payload: unknown = JSON.parse(row.payload);
  const about = {
    eventId: row.event_id,
    at: row.at,
    userId: row.user_id,
    op: tagPayloadSchema.parse(payload).op,
  };
  if (raw.kind === "reject_tag") {
    return { ...about, kind: "reject_tag", word: tagRejectedPayloadSchema.parse(payload).word };
  }
  const common = { ...about, tagId: tagRowSchema.parse(raw).tag };
  if (raw.kind === "create_tag" || raw.kind === "update_tag") {
    const body = tagBodyPayloadSchema.parse(payload);
    const tag: Tag = {
      name: body.name,
      byModel: body.by_model,
      createdAt: new Date(body.created_at),
    };
    return { ...common, kind: raw.kind, tag };
  }
  if (raw.kind === "delete_tag") {
    const { merged_into } = tagDeletedPayloadSchema.parse(payload);
    return { ...common, kind: "delete_tag", mergedInto: merged_into };
  }
  return {
    ...common,
    kind: tagItemKindSchema.parse(raw.kind),
    itemId: itemIdSchema.parse(raw.item_id),
  };
}

/**
 * Append one batch of subscription events as one object, so the batch is
 * recorded whole or not at all. Returns the key it was written to.
 */
export async function appendSubscriptionEvents(
  storage: Storage,
  events: [SubscriptionEvent, ...SubscriptionEvent[]],
): Promise<string> {
  const rows = events.map(toSubscriptionRow);
  // A row the reader refuses stops it for good, so none is ever written.
  for (const row of rows) fromSubscriptionRow(row);
  return putBatch(storage, rows, events[0].at, ".parquet");
}

/**
 * The same for item-state events. `writtenAt` names the object, not the events'
 * own `at`: they may have waited for storage for days, and a day that has been
 * compacted must not get another object.
 */
export async function appendItemStateEvents(
  storage: Storage,
  events: [ItemStateEvent, ...ItemStateEvent[]],
  writtenAt: Date,
): Promise<string> {
  const rows = events.map(toItemStateRow);
  for (const row of rows) fromItemStateRow(row);
  return putBatch(storage, rows, writtenAt, ITEM_STATE_SUFFIX);
}

/** The same for tag events. */
export async function appendTagEvents(
  storage: Storage,
  events: [TagEvent, ...TagEvent[]],
  writtenAt: Date,
): Promise<string> {
  const rows = events.map(toTagRow);
  for (const row of rows) fromTagRow(row);
  return putBatch(storage, rows, writtenAt, TAGS_SUFFIX);
}

async function putBatch(
  storage: Storage,
  rows: Record<string, unknown>[],
  writtenAt: Date,
  suffix: string,
): Promise<string> {
  const iso = writtenAt.toISOString();
  // The same shape as a collector run id, so batch ids sort by write time too.
  const stamp = iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const batchId = `${stamp}-${crypto.randomUUID().slice(0, 8)}`;
  const key = `${EVENTS_PREFIX}dt=${iso.slice(0, 10)}/${batchId}${suffix}`;
  await storage.put(key, writeParquet(rows, EVENT_SCHEMA));
  return key;
}

/**
 * Every subscription event in storage, in no particular order.
 *
 * An object or a row that cannot be read is an error that names it, never a
 * skip: leaving one out would drop a subscription from the list, or bring back
 * one that was removed, without anybody noticing.
 */
export async function readSubscriptionEvents(storage: Storage): Promise<SubscriptionEvent[]> {
  const keys = await eventKeys(
    storage,
    (key) => !key.endsWith(ITEM_STATE_SUFFIX) && !key.endsWith(TAGS_SUFFIX),
  );
  return readObjects(storage, keys, (rows) =>
    // A kind this version does not know is some later reader's.
    rows.filter((row) => SUBSCRIPTION_KINDS.has(row.kind)).map(fromSubscriptionRow),
  );
}

/** The objects that hold item-state events, without opening any. */
function itemStateKeys(storage: Storage): Promise<string[]> {
  return eventKeys(storage, (key) => key.endsWith(ITEM_STATE_SUFFIX));
}

export async function hasItemStateEvents(storage: Storage): Promise<boolean> {
  return (await itemStateKeys(storage)).length > 0;
}

/**
 * Every item-state event in storage, in no particular order. As strict as the
 * reader above: a mark left out would silently turn an article unread.
 */
export async function readItemStateEvents(storage: Storage): Promise<ItemStateEvent[]> {
  return readObjects(storage, await itemStateKeys(storage), (rows) => rows.map(fromItemStateRow));
}

/** The objects that hold tag events, without opening any. */
function tagKeys(storage: Storage): Promise<string[]> {
  return eventKeys(storage, (key) => key.endsWith(TAGS_SUFFIX));
}

export async function hasTagEvents(storage: Storage): Promise<boolean> {
  return (await tagKeys(storage)).length > 0;
}

/** Every tag event in storage, in no particular order. As strict as the readers above. */
export async function readTagEvents(storage: Storage): Promise<TagEvent[]> {
  return readObjects(storage, await tagKeys(storage), (rows) => rows.map(fromTagRow));
}

async function eventKeys(storage: Storage, wanted: (key: string) => boolean): Promise<string[]> {
  return (await storage.list(EVENTS_PREFIX)).filter(
    (key) => key.endsWith(".parquet") && wanted(key),
  );
}

async function readObjects<T>(
  storage: Storage,
  keys: string[],
  parse: (rows: Record<string, unknown>[]) => T[],
): Promise<T[]> {
  const events: T[] = [];
  for (let start = 0; start < keys.length; start += READ_CONCURRENCY) {
    const batch = keys.slice(start, start + READ_CONCURRENCY);
    for (const read of await Promise.all(batch.map((key) => readObject(storage, key, parse)))) {
      for (const event of read) events.push(event);
    }
  }
  return events;
}

async function readObject<T>(
  storage: Storage,
  key: string,
  parse: (rows: Record<string, unknown>[]) => T[],
): Promise<T[]> {
  try {
    const bytes = await storage.get(key);
    if (bytes === null) throw new Error("object is gone");
    return parse(await readParquet(bytes));
  } catch (error) {
    throw new Error(
      `cannot read ${storage.locate(key)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
