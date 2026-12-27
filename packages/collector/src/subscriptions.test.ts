import { describe, expect, test } from "bun:test";

import { toCollectorSubscription } from "./subscriptions.ts";

describe("toCollectorSubscription", () => {
  const subscription = {
    id: "11111111-1111-1111-1111-111111111111",
    userId: "u",
    kind: "feed" as const,
    url: "https://a.example/feed.xml",
    config: { depth: 2 },
    title: "A",
    siteUrl: null,
    fetchIntervalSeconds: 900,
    disabled: false,
    labels: ["news"],
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
  };

  test("carries what fetching takes, and the person's choice as the status", () => {
    expect(toCollectorSubscription(subscription)).toEqual({
      id: subscription.id,
      kind: "feed",
      url: subscription.url,
      config: { depth: 2 },
      fetchIntervalSeconds: 900,
      status: "active",
    });
    expect(toCollectorSubscription({ ...subscription, disabled: true }).status).toBe("disabled");
  });
});
