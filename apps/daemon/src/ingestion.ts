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
import { createDerived } from "./derived.ts";
import { createItemStates } from "./item-state.ts";
import { createLoader, type LoadResult } from "./load/loader.ts";
import { createLoadRunner } from "./load/runner.ts";
import { ifFree, whenFree } from "./lock.ts";
import { createSubscriptions } from "./subscriptions.ts";
import { createTagging } from "./tagging.ts";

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
    | "LOOPS_ENABLED"
  >;
  log: (message: string) => void;
  /** The collector's own default (five minutes) when left out. */
  flushIntervalMs?: number;
  signal?: AbortSignal;
  /** Ends loading between two objects. A daemon has none: it loads to the end. */
  loadSignal?: AbortSignal | undefined;
  /**
   * Whether this process looks after item_state and the tags. A round does not: the daemon
   * beside it may be writing what somebody marks just then. On a new database
   * articles therefore show as unread until the daemon has started on it.
   */
  marks?: boolean;
};

/** What the rest of the daemon asks of a collector. */
export type CollectorHandle = Pick<ReturnType<typeof createCollector>, "tick" | "flush">;

/**
 * The subscription list, what was read, starred and tagged, the collector and the
 * loader, with what the models made, as the daemon runs them: every collector flush that had something to
 * write (an empty one does not call onFlush) is followed by a load, on the
 * runner's one chain. The tests build the same thing, so what they check is
 * the daemon's wiring and not a copy of it.
 */
export function createIngestion(deps: IngestionDeps) {
  const loader = createLoader({
    sql: deps.sql,
    storage: deps.storage,
    log: (message) => deps.log(`load: ${message}`),
    signal: deps.loadSignal,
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
  const tagging = createTagging({
    sql: deps.sql,
    storage: deps.storage,
    spoolDir: deps.config.SPOOL_DIR,
    spooled: deps.config.SPOOL_ENABLED,
    log: (message) => deps.log(`tags: ${message}`),
  });
  const derived = createDerived({
    sql: deps.sql,
    storage: deps.storage,
    log: (message) => deps.log(`derived: ${message}`),
    signal: deps.loadSignal,
  });
  const loadWith = (again: boolean, load: () => Promise<LoadResult>): Promise<LoadResult> =>
    whenFree(deps.sql, "loader", () =>
      derived.around(again, async () => {
        const result = await load();
        return { result, allItems: result.stoppedAt === null && !deps.loadSignal?.aborted };
      }),
    );
  // A row's link to its subscription is made when its object loads and not
  // again, so `sources` has to hold the list before anything does. item_state
  // goes first so that no article is shown as unread that was read.
  const loads = createLoadRunner({
    loadPending: async () => {
      await subscriptions.list();
      if (deps.marks ?? true) {
        await itemStates.open();
        await tagging.open();
      }
      const result = await loadWith(false, () => loader.loadPending());
      await derived.flush().catch((error: unknown) => {
        deps.log(
          `derived: not written to storage, trying again with the next load: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      return result;
    },
    reload: async () => {
      await subscriptions.rebuild();
      await itemStates.rebuild();
      await tagging.rebuild();
      await derived.flushAll();
      return loadWith(true, () => loader.reload());
    },
    // Also alone: what was read before another process wrote must not be written
    // after it.
    syncSourceState: () => whenFree(deps.sql, "loader", () => loader.syncSourceState()),
  });

  const fresh = () =>
    createCollector({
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
  // With loops, one collector for the life of the process, and nobody else
  // fetches. Without them this process is one of several that do, and a
  // collector reads the fetch state once and then trusts its memory. So each
  // run gets a new one, and has written what it fetched before the next may.
  const collector: CollectorHandle = deps.config.LOOPS_ENABLED
    ? fresh()
    : {
        async tick(list, options) {
          const run = await ifFree(deps.sql, "collector", async () => {
            const once = fresh();
            const result = await once.tick(list, options);
            await once.flush();
            return result;
          });
          return run.done ? run.result : { subscriptions: [], busy: true };
        },
        // Nothing is ever left to write.
        flush: async () => null,
      };

  /** What a subscription would deliver, fetched now and recorded nowhere. */
  const preview = (
    subscription: Pick<Subscription, "url" | "kind" | "config">,
  ): Promise<PreviewResult> =>
    previewSubscription(subscription, {
      fetcher: deps.fetcher,
      timeoutMs: deps.config.FETCH_TIMEOUT_MS,
      signal: deps.signal,
    });

  return { subscriptions, itemStates, tagging, derived, collector, loads, preview };
}
