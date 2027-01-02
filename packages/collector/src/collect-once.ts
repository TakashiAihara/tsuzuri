import { foldSubscriptions } from "@tsuzuri/core";
import { readSubscriptionEvents, type Storage } from "@tsuzuri/store";

import { createCollector, type SubscriptionResult } from "./collector.ts";
import type { CollectorConfig } from "./config.ts";
import { createFetcher, type Fetcher } from "./fetcher.ts";
import type { FetchSecrets } from "./secrets.ts";
import { toCollectorSubscription } from "./subscriptions.ts";

export type CollectOnceOptions = {
  storage: Storage;
  config: CollectorConfig;
  /** What rules may name; see fetchSecretsFromEnv. None if left out. */
  secrets?: FetchSecrets;
  /** Ignore schedules and backoff. A disabled subscription is still skipped. */
  all?: boolean;
  /** Ends the fetches in flight. What was fetched by then is still written. */
  signal?: AbortSignal;
  /** Replaces the HTTP client in tests. */
  fetcher?: Fetcher;
};

export type CollectOnceResult = {
  /** Every subscription in storage, due or not. */
  subscriptions: number;
  /** One entry per subscription that was fetched. */
  results: SubscriptionResult[];
  /** Told to stop before it was through; what is left stays due. */
  interrupted: boolean;
};

/**
 * One run of the collector on its own: read the subscription list from
 * storage, fetch what is due, write the items, stop.
 *
 * Needs nothing but storage, so it can run from cron on a host that has
 * neither the daemon nor PostgreSQL. It must be the only collector writing to
 * that storage; see COLLECTOR_ENABLED in the daemon.
 */
export async function collectOnce(options: CollectOnceOptions): Promise<CollectOnceResult> {
  const { storage, config, signal } = options;
  const events = await readSubscriptionEvents(storage);
  // Not the same as having unsubscribed from everything, which leaves events.
  // From cron, a wrong path that counted as success would never be noticed.
  if (events.length === 0) {
    throw new Error(
      `no subscriptions were ever recorded in ${storage.describe()}; ` +
        "it may be the wrong storage, or the daemon has not started on it yet",
    );
  }
  const list = foldSubscriptions(events);
  const collector = createCollector({
    storage,
    fetcher:
      options.fetcher ??
      createFetcher({
        userAgent: config.USER_AGENT,
        timeoutMs: config.FETCH_TIMEOUT_MS,
        hostMinIntervalMs: config.HOST_MIN_INTERVAL_MS,
        allowPrivateTargets: config.FETCH_ALLOW_PRIVATE_TARGETS,
        ...(options.secrets ? { secrets: options.secrets } : {}),
      }),
    degradeAfterFailures: config.DEGRADE_AFTER_FAILURES,
    concurrency: config.FETCH_CONCURRENCY,
    fetchTimeoutMs: config.FETCH_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  const { subscriptions: results } = await collector.tick(list.map(toCollectorSubscription), {
    force: options.all ?? false,
  });
  // Asked before the flush: a stop that comes while it writes changes nothing.
  const interrupted = signal?.aborted ?? false;
  await collector.flush();
  return { subscriptions: list.length, results, interrupted };
}
