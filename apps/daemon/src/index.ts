import { toCollectorSubscription } from "@tsuzuri/collector";

import { createApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import { afterQuiet } from "./quiet.ts";
import { startParts } from "./startup.ts";
import { createUi } from "./ui.ts";

const config = loadConfig();
const shutdown = new AbortController();
const parts = await startParts(config, shutdown.signal);
const { subscriptions, itemStates, tagging, collector, loads, preview } = parts;
const { embeddings, interest, clustering, enrichment } = parts;

async function loadAndLog(): Promise<boolean> {
  try {
    await loads.load();
    return true;
  } catch (error) {
    console.error("load failed:", error);
    return false;
  }
}

/**
 * Polling loop.
 *
 * Which subscriptions are due is the collector's call, from its own state in
 * storage, so a restart does not reset every schedule and re-poll all of them
 * at once. The loop waits for each tick before sleeping, so ticks never overlap.
 */
const SCHEDULER_TICK_MS = 30_000;
let stopping = false;
let inFlight: Promise<void> = Promise.resolve();

async function tick(): Promise<void> {
  try {
    await collector.tick((await subscriptions.list()).map(toCollectorSubscription));
  } catch (error) {
    console.error("scheduler tick failed:", error);
  }
}

async function scheduler(): Promise<void> {
  while (!stopping) {
    inFlight = tick();
    await inFlight;
    await Bun.sleep(SCHEDULER_TICK_MS);
  }
}

/**
 * With the collector running elsewhere no flush here says that something new
 * is in storage, so the daemon looks. As often as a collector writes at most,
 * since each look costs a listing.
 */
const LOAD_INTERVAL_MS = 300_000;

async function loadPeriodically(): Promise<void> {
  while (!stopping) {
    await Bun.sleep(LOAD_INTERVAL_MS);
    if (!stopping) await loadAndLog();
  }
}

const app = createApi({
  db: parts.db,
  sql: parts.sql,
  config,
  embeddings,
  interest,
  clustering,
  enrichment,
  subscriptions,
  itemStates,
  tagging,
  collector,
  loads,
  preview,
});
app.route("/ui", createUi());
app.get("/", (c) => c.redirect("/ui/"));
const server = Bun.serve({
  hostname: config.HOST,
  port: config.PORT,
  // Bun hangs up after 10 seconds without a byte, and a rebuild, a fetch of
  // everything or an enrichment run answers only when it is done.
  idleTimeout: 0,
  fetch: afterQuiet(app.fetch),
});

console.error(`tsuzuri daemon listening on http://${config.HOST}:${config.PORT}`);
// Objects written before a restart are caught up after the server is up, so
// /health answers during a long backlog; the runner orders it before any
// load a flush queues.
if (config.LOOPS_ENABLED) {
  void loadAndLog();
  void (config.COLLECTOR_ENABLED ? scheduler() : loadPeriodically());
} else {
  console.error("answering requests only (LOOPS_ENABLED=false); round.ts does the rest");
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    // A second signal means the operator will not wait for the graceful path.
    if (stopping) process.exit(1);
    stopping = true;
    let code = 0;
    try {
      // No new /ingest/run or /rebuild while the last flush and load run.
      // stop() waits for requests in progress, so abort first: an
      // /ingest/run waiting on a slow fetch then ends with it instead of
      // holding stop().
      const stopped = server.stop();
      shutdown.abort();
      // Likewise an /enrich or an /interest/rebuild: it may be waiting for a
      // round to end, or for a model. An /enrich under way answers with what it
      // has done, and that it was cut short.
      void enrichment.stop();
      void interest.stop();
      await stopped;
      // First, because what follows can take long and a supervisor may cut it
      // short. Nothing is lost when this fails. With a spool the marks stay in
      // SPOOL_DIR and go with the first flush after the next start. Without one
      // they are in storage, and a change that PostgreSQL did not take is shown
      // by a rebuild.
      for (const [what, journal] of [
        ["reads and stars", itemStates],
        ["tags", tagging],
      ] as const) {
        try {
          await journal.stop();
        } catch (error) {
          console.error(
            config.SPOOL_ENABLED
              ? `${what} not written to storage yet:`
              : `the last change to ${what} may not show until tsuzuri rebuild has run:`,
            error,
          );
          code = 1;
        }
      }
      await inFlight;
      // A storage failure here loses only what this flush held, and the
      // fetch state was not advanced for it, so the next start fetches it
      // again. A flush that wrote has already queued its load.
      let flushed = null;
      try {
        if (config.COLLECTOR_ENABLED) flushed = await collector.flush();
      } catch (error) {
        console.error("final flush failed:", error);
        code = 1;
      }
      if (config.LOOPS_ENABLED && flushed === null && !(await loadAndLog())) code = 1;
      await loads.settled();
      await parts.stop();
    } catch (error) {
      console.error("shutdown failed:", error);
      code = 1;
    } finally {
      process.exit(code);
    }
  });
}
