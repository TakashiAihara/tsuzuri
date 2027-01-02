import { toCollectorSubscription } from "@tsuzuri/collector";

import { createDatabase } from "@tsuzuri/db";

import { loadConfig } from "./config.ts";
import { ifFree } from "./lock.ts";
import { startParts } from "./startup.ts";

/**
 * One round of what the daemon's loops do, and then the end: fetch what is due,
 * load it, embed, cluster, learn from what was read, and ask the chat model.
 *
 * For a schedule, beside a daemon with LOOPS_ENABLED=false. A round that is
 * started while another one runs ends at once. Whatever a round does not get
 * to, because its time is up or a step failed, is still waiting for the next.
 */

const config = { ...loadConfig(), LOOPS_ENABLED: false };

const interrupted = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // A second signal means the operator will not wait for the graceful path.
    if (interrupted.signal.aborted) process.exit(1);
    interrupted.abort();
  });
}
/** The database went away, and with it what keeps another round out. */
const lost = new AbortController();
const over = AbortSignal.any([
  interrupted.signal,
  lost.signal,
  AbortSignal.timeout(config.ROUND_MAX_SECONDS * 1000),
]);

/**
 * Loading gets as long again. It is what makes the articles readable, so it
 * also runs when fetching took all the time, and a backlog has to end somewhere.
 */
const loadSignal = AbortSignal.any([
  interrupted.signal,
  lost.signal,
  AbortSignal.timeout(config.ROUND_MAX_SECONDS * 2000),
]);

/**
 * What is at work then gets a moment to end by itself. What does not, because
 * it waits for a lock or PostgreSQL is slow, is left as if the process had
 * died: every write is a transaction or a whole object.
 */
const graceMs = Math.min(10, config.ROUND_MAX_SECONDS) * 1000;
const givenUp = new Promise<null>((resolve) => {
  loadSignal.addEventListener("abort", () => setTimeout(resolve, graceMs, null), { once: true });
});

const aheadMs = (config.ROUND_INTERVAL_SECONDS * 1000) / 2;

let failed = false;
/** A step that fails is reported, and the ones after it still get their turn. */
async function step(name: string, work: () => Promise<string>): Promise<void> {
  if (over.aborted) return;
  const started = Date.now();
  try {
    const outcome = await work();
    console.error(`${name}: ${outcome} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  } catch (error) {
    // Cut short is not failed: what it was working on is still waiting.
    if (over.aborted) return;
    console.error(`${name} failed:`, error);
    failed = true;
  }
}

// On a connection of its own, so that a round that is not needed has not
// prepared anything either.
const locks = createDatabase({ url: config.DATABASE_URL, max: 1 });
const ending = [() => locks.close()];

const round = ifFree(locks.sql, "round", async () => {
  const parts = await startParts(config, over, { marks: false, loadSignal });
  ending.unshift(() => parts.stop());
  await step("fetch", async () => {
    // tsuzuri collect does it, and two collectors must not share a storage.
    if (!config.COLLECTOR_ENABLED) return "off";
    const list = (await parts.subscriptions.list()).map(toCollectorSubscription);
    const { subscriptions, busy } = await parts.collector.tick(list, { aheadMs });
    if (busy) return "left to another process that is fetching";
    const failures = subscriptions.filter((result) => result.status === "failed").length;
    return `${subscriptions.length} of ${list.length} subscriptions, ${failures} failed`;
  });
  try {
    await parts.loads.load();
    console.error(`load: ${parts.loads.totals().inserted} new articles`);
    const stoppedAt = parts.loads.last()?.stoppedAt;
    if (stoppedAt) throw new Error(`stopped at ${stoppedAt.key}: ${stoppedAt.error}`);
  } catch (error) {
    console.error("load failed:", error);
    failed = true;
  }

  await step("embed", async () => {
    let embedded = 0;
    for (;;) {
      const pass = await parts.embeddings.runPass(over);
      if (!pass) return "off";
      embedded += pass.embedded;
      if (pass.idle || over.aborted) return `${embedded} articles`;
    }
  });
  await step("cluster", async () => {
    if (!config.CLUSTERING_ENABLED) return "off";
    over.addEventListener("abort", () => void parts.clustering.stop(), { once: true });
    let joined = 0;
    for (;;) {
      const pass = await parts.clustering.runPass();
      joined += pass.joined;
      if (pass.idle || over.aborted) return `${joined} articles joined a story`;
    }
  });
  await step("interest", async () => {
    // It may be waiting for a rebuild that somebody asked the daemon for.
    over.addEventListener("abort", () => void parts.interest.stop(), { once: true });
    await parts.interest.rebuildIfDue(aheadMs);
    return config.INTEREST_SCORING_ENABLED ? "up to date" : "off";
  });
  await step("enrich", async () => {
    // A request in flight can take minutes, so the end of the round ends it.
    const stop = () => void parts.enrichment.stop();
    over.addEventListener("abort", stop, { once: true });
    let items = 0;
    for (;;) {
      const pass = await parts.enrichment.runPass();
      items += pass.items;
      if (pass.error) throw new Error(pass.error);
      if (pass.idle || over.aborted) return `${items} articles`;
    }
  });
}).catch((error: unknown) => {
  console.error("the round was given up:", error);
  failed = true;
  lost.abort();
  return null;
});
const run = await Promise.race([round, givenUp]);

if (run && !run.done) console.error("another round is running; nothing to do");
if (interrupted.signal.aborted) console.error("interrupted");
else if (over.aborted && !lost.signal.aborted)
  console.error(`stopped after ${config.ROUND_MAX_SECONDS} s`);
// Whatever still hangs on a connection that is gone does not hold this up.
await Promise.race([Promise.allSettled(ending.map((end) => end())), Bun.sleep(graceMs)]);
process.exit(failed ? 1 : 0);
