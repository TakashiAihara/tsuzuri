import { describe, expect, test } from "bun:test";

import { foldSubscriptions, type Subscription, type SubscriptionEvent } from "./subscription.ts";

const subscription = (extra: Partial<Subscription> = {}): Subscription => ({
  id: "s1",
  userId: "u1",
  kind: "feed",
  url: "https://a.example/feed.xml",
  config: {},
  title: null,
  siteUrl: null,
  fetchIntervalSeconds: 3600,
  disabled: false,
  labels: [],
  createdAt: new Date("2026-11-01T00:00:00.000Z"),
  ...extra,
});

let nextId = 0;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute));
const subscribe = (minute: number, extra: Partial<Subscription> = {}): SubscriptionEvent => ({
  eventId: `e${String(nextId++).padStart(4, "0")}`,
  at: at(minute),
  kind: "subscribe",
  subscription: subscription({ createdAt: at(minute), ...extra }),
});
const update = (minute: number, extra: Partial<Subscription> = {}): SubscriptionEvent => ({
  eventId: `e${String(nextId++).padStart(4, "0")}`,
  at: at(minute),
  kind: "update_subscription",
  subscription: subscription(extra),
});
const unsubscribe = (minute: number, subscriptionId = "s1"): SubscriptionEvent => ({
  eventId: `e${String(nextId++).padStart(4, "0")}`,
  at: at(minute),
  kind: "unsubscribe",
  subscriptionId,
  userId: "u1",
});

describe("foldSubscriptions", () => {
  test("the last event about a subscription decides", () => {
    const events = [
      subscribe(0),
      update(1, { labels: ["news"] }),
      update(2, { labels: ["news"], disabled: true }),
    ];
    expect(foldSubscriptions(events)).toEqual([subscription({ labels: ["news"], disabled: true })]);
  });

  test("the order events are read in does not matter", () => {
    const events = [update(2, { title: "last" }), subscribe(0), update(1, { title: "middle" })];
    expect(foldSubscriptions(events).map((s) => s.title)).toEqual(["last"]);
    expect(foldSubscriptions(events.toReversed()).map((s) => s.title)).toEqual(["last"]);
  });

  test("events at the same instant are ordered by event id", () => {
    const low: SubscriptionEvent = { ...update(1, { title: "low" }), eventId: "a" };
    const high: SubscriptionEvent = { ...update(1, { title: "high" }), eventId: "b" };
    expect(foldSubscriptions([high, low]).map((s) => s.title)).toEqual(["high"]);
    expect(foldSubscriptions([low, high]).map((s) => s.title)).toEqual(["high"]);
  });

  test("unsubscribing removes it, and subscribing again is another subscription", () => {
    const events = [subscribe(0), unsubscribe(1), subscribe(2, { id: "s2" })];
    expect(foldSubscriptions(events).map((s) => s.id)).toEqual(["s2"]);
  });

  test("reading the same event twice changes nothing", () => {
    const event = subscribe(0);
    expect(foldSubscriptions([event, event])).toHaveLength(1);
  });

  test("of two live subscriptions to one URL the newest counts", () => {
    const events = [subscribe(5, { id: "later" }), subscribe(1, { id: "first" })];
    expect(foldSubscriptions(events).map((s) => s.id)).toEqual(["later"]);
  });

  test("two users may hold the same URL", () => {
    const events = [subscribe(0, { id: "a" }), subscribe(1, { id: "b", userId: "u2" })];
    expect(foldSubscriptions(events).map((s) => s.id)).toEqual(["a", "b"]);
  });

  test("lists the oldest subscription first, ties by id", () => {
    const events = [
      subscribe(3, { id: "c", url: "https://c.example/f" }),
      subscribe(1, { id: "b", url: "https://b.example/f" }),
      subscribe(1, { id: "a", url: "https://a.example/f" }),
    ];
    expect(foldSubscriptions(events).map((s) => s.id)).toEqual(["a", "b", "c"]);
  });
});
