import type { SourceKind } from "./types.ts";

/**
 * A subscription as the person who made it described it.
 *
 * Only what a person decides is here. How fetching it is going — ETag, next
 * due time, failures, whether it is degraded or unsupported — is the
 * collector's and lives in its own state, so neither side can overwrite the
 * other's half.
 */
export type Subscription = {
  /** Given once, when the subscription is made. Items refer to it. */
  id: string;
  userId: string;
  kind: SourceKind;
  url: string;
  /** Settings of the implementation that handles `kind`, opaque to everything else. */
  config: Record<string, unknown>;
  title: string | null;
  siteUrl: string | null;
  fetchIntervalSeconds: number;
  /** The person's choice not to fetch it. The items it delivered stay. */
  disabled: boolean;
  /** In the form normalizeLabels gives them. */
  labels: string[];
  createdAt: Date;
};

/**
 * One recorded change to the subscription list.
 *
 * `subscribe` and `update_subscription` carry the whole subscription as it is
 * after the change, not the difference. The last event about a subscription is
 * therefore all there is to know about it.
 */
export type SubscriptionEvent = { eventId: string; at: Date } & (
  | { kind: "subscribe" | "update_subscription"; subscription: Subscription }
  | { kind: "unsubscribe"; subscriptionId: string; userId: string }
);

function subjectOf(event: SubscriptionEvent): string {
  return event.kind === "unsubscribe" ? event.subscriptionId : event.subscription.id;
}

/** The order of events: by `at`, ties broken by `event_id`. */
function isLater(a: SubscriptionEvent, b: SubscriptionEvent): boolean {
  const difference = a.at.getTime() - b.at.getTime();
  return difference === 0 ? a.eventId > b.eventId : difference > 0;
}

/** The last event about each subscription, whatever order they are given in. */
export function latestSubscriptionEvents(
  events: Iterable<SubscriptionEvent>,
): Map<string, SubscriptionEvent> {
  const latest = new Map<string, SubscriptionEvent>();
  for (const event of events) {
    const subject = subjectOf(event);
    const known = latest.get(subject);
    if (known === undefined || isLater(event, known)) latest.set(subject, event);
  }
  return latest;
}

/**
 * The subscription list the events add up to, oldest subscription first.
 *
 * One user holds at most one subscription per URL. A second one can still end up
 * recorded, by a write that was reported as failed and arrived much later or by
 * two daemons on one storage, and a list that broke the rule could not be
 * stored. The newest counts: it is the one that has been in use since.
 */
export function foldSubscriptions(events: Iterable<SubscriptionEvent>): Subscription[] {
  const live: Subscription[] = [];
  for (const event of latestSubscriptionEvents(events).values()) {
    if (event.kind !== "unsubscribe") live.push(event.subscription);
  }
  live.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));

  const byUrl = new Map<string, Subscription>();
  for (const subscription of live) {
    byUrl.set(JSON.stringify([subscription.userId, subscription.url]), subscription);
  }
  const counted = new Set(byUrl.values());
  return live.filter((subscription) => counted.has(subscription));
}
