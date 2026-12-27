import type { Subscription } from "@tsuzuri/core";

import type { CollectorSubscription } from "./collector.ts";

/**
 * What the collector needs of a subscription. The person's choice is the only
 * status it is told; every other one is its own, from its state in storage.
 */
export function toCollectorSubscription(subscription: Subscription): CollectorSubscription {
  return {
    id: subscription.id,
    kind: subscription.kind,
    url: subscription.url,
    config: subscription.config,
    fetchIntervalSeconds: subscription.fetchIntervalSeconds,
    status: subscription.disabled ? "disabled" : "active",
  };
}
