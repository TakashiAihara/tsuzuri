import {
  createCollector,
  type Fetcher,
  type PreviewResult,
  previewSubscription,
} from "@tsuzuri/collector";
import type { Subscription } from "@tsuzuri/core";
import type { Storage } from "@tsuzuri/store";
import type postgres from "postgres";

import type { Config } from "./config.ts";
import { createItemStates } from "./item-state.ts";
import { createLoader } from "./load/loader.ts";
import { createLoadRunner } from "./load/runner.ts";
import { createSubscriptions } from "./subscriptions.ts";

export type IngestionDeps = {
  sql: postgres.Sql;
  storage: Storage;
  fetcher: Fetcher;
  config: Pick<
    Config,
    | "DEGRADE_AFTER_FAILURES"
    | "FETCH_CONCURRENCY"
    | "FETCH_TIMEOUT_MS"
    | "SPOOL_DIR"
    | "SPOOL_ENABLED"
  >;
  log: (message: string) => void;
  /** The collector's own default (five minutes) when left out. */
  flushIntervalMs?: number;
  signal?: AbortSignal;
};

/**
 * The subscription list, what was read and starred, the collector and the
 * loader as the daemon runs them: every collector flush that had something to
 * write (an empty one does not call onFlush) is followed by a load, on the
 * runner's one chain. The tests build the same thing, so what they check is
 * the daemon's wiring and not a copy of it.
 */
export function createIngestion(deps: IngestionDeps) {
  const loader = createLoader({
    sql: deps.sql,
    storage: deps.storage,
    log: (message) => deps.log(`load: ${message}`),
  });
  const subscriptions = createSubscriptions({
    sql: deps.sql,
    storage: deps.storage,
    log: (message) => deps.log(`subscriptions: ${message}`),
  });
  const itemStates = createItemStates({
    sql: deps.sql,
    storage: deps.storage,
    spoolDir: deps.config.SPOOL_DIR,
    spooled: deps.config.SPOOL_ENABLED,
    log: (message) => deps.log(`item state: ${message}`),
  });
  // A row's link to its subscription is made when its object loads and not
  // again, so `sources` has to hold the list before anything does. item_state
  // goes first so that no article is shown as unread that was read.
  const loads = createLoadRunner({
    loadPending: async () => {
      await subscriptions.list();
      await itemStates.open();
      return loader.loadPending();
    },
    reload: async () => {
      await subscriptions.rebuild();
      await itemStates.rebuild();
      return loader.reload();
    },
    syncSourceState: () => loader.syncSourceState(),
  });

  const collector = createCollector({
    storage: deps.storage,
    fetcher: deps.fetcher,
    degradeAfterFailures: deps.config.DEGRADE_AFTER_FAILURES,
    concurrency: deps.config.FETCH_CONCURRENCY,
    fetchTimeoutMs: deps.config.FETCH_TIMEOUT_MS,
    flushIntervalMs: deps.flushIntervalMs,
    signal: deps.signal,
    // Queued, not awaited: the flush runs inside the collector's chain, and a
    // long load (or a rebuild ahead of it) must not hold up fetching. A
    // PostgreSQL error does not fail the flush either; its files are already
    // safe in storage and the next load retries them. Callers that need the
    // load done wait on loads.settled().
    onFlush: () => {
      loads.load().catch((error: unknown) => {
        deps.log(`load failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
  });

  /** What a subscription would deliver, fetched now and recorded nowhere. */
  const preview = (
    subscription: Pick<Subscription, "url" | "kind" | "config">,
  ): Promise<PreviewResult> =>
    previewSubscription(subscription, {
      fetcher: deps.fetcher,
      timeoutMs: deps.config.FETCH_TIMEOUT_MS,
      signal: deps.signal,
    });

  return { subscriptions, itemStates, collector, loads, preview };
}
