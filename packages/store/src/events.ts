import {
  normalizeLabels,
  type Subscription,
  type SubscriptionEvent,
  sourceKindSchema,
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
 * `kind`; subscription events use `source_id` and `payload`.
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

const rowSchema = z.object({
  schema_version: z.literal(EVENT_SCHEMA_VERSION),
  event_id: z.string().min(1),
  // guid, not uuid: PostgreSQL takes ids that are no RFC 9562 version, and the
  // built-in user's is one of them.
  user_id: z.guid(),
  source_id: z.guid(),
  at: z.date(),
});

function toRow(event: SubscriptionEvent): Record<string, unknown> {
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

function fromRow(raw: Record<string, unknown>): SubscriptionEvent {
  const row = rowSchema.parse(raw);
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

/**
 * Append one batch of subscription events as one object, so the batch is
 * recorded whole or not at all. Returns the key it was written to.
 */
export async function appendSubscriptionEvents(
  storage: Storage,
  events: [SubscriptionEvent, ...SubscriptionEvent[]],
): Promise<string> {
  const iso = events[0].at.toISOString();
  // The same shape as a collector run id, so batch ids sort by write time too.
  const stamp = iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const batchId = `${stamp}-${crypto.randomUUID().slice(0, 8)}`;
  const key = `${EVENTS_PREFIX}dt=${iso.slice(0, 10)}/${batchId}.parquet`;
  const rows = events.map(toRow);
  // A row the reader refuses stops it for good, so none is ever written.
  for (const row of rows) fromRow(row);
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
  const keys = (await storage.list(EVENTS_PREFIX)).filter((key) => key.endsWith(".parquet"));
  const events: SubscriptionEvent[] = [];
  for (let start = 0; start < keys.length; start += READ_CONCURRENCY) {
    const batch = keys.slice(start, start + READ_CONCURRENCY);
    for (const read of await Promise.all(batch.map((key) => readObject(storage, key)))) {
      events.push(...read);
    }
  }
  return events;
}

async function readObject(storage: Storage, key: string): Promise<SubscriptionEvent[]> {
  try {
    const bytes = await storage.get(key);
    if (bytes === null) throw new Error("object is gone");
    const rows = await readParquet(bytes);
    // Item and tag events share the table and are not this reader's.
    return rows.filter((row) => SUBSCRIPTION_KINDS.has(row.kind)).map(fromRow);
  } catch (error) {
    throw new Error(
      `cannot read ${storage.locate(key)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
