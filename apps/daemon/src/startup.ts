import { createFetcher, fetchSecretsFromEnv, seedState } from "@tsuzuri/collector";
import { createChatProvider } from "@tsuzuri/core";
import { createDatabase, migrate, sources } from "@tsuzuri/db";
import { storageFromEnv } from "@tsuzuri/store";

import type { Config } from "./config.ts";
import { createClusteringService } from "./enrich/clustering.ts";
import { createEmbeddingService } from "./enrich/embeddings.ts";
import { createEnrichmentService } from "./enrich/enrichment.ts";
import { createInterestService } from "./enrich/interest.ts";
import { createIngestion } from "./ingestion.ts";
import { ifFree } from "./lock.ts";
import { toSeedEntries } from "./seed.ts";

/**
 * Everything the daemon is made of, connected and started, short of serving
 * requests. What serves them (index.ts) and what does one round of the
 * background work and ends (round.ts) both begin here.
 *
 * `signal` ends the fetches in flight. An aborted fetch leaves its
 * subscription's state untouched and it is fetched next time.
 */
export async function startParts(
  config: Config,
  signal: AbortSignal,
  { marks = true, loadSignal }: { marks?: boolean; loadSignal?: AbortSignal } = {},
) {
  const { db, sql, close } = createDatabase({ url: config.DATABASE_URL });

  const applied = await migrate(sql);
  if (applied.applied.length > 0) {
    console.error(`migrations applied: ${applied.applied.join(", ")}`);
  }

  const fetcher = createFetcher({
    userAgent: config.USER_AGENT,
    timeoutMs: config.FETCH_TIMEOUT_MS,
    hostMinIntervalMs: config.HOST_MIN_INTERVAL_MS,
    allowPrivateTargets: config.FETCH_ALLOW_PRIVATE_TARGETS,
    secrets: fetchSecretsFromEnv(process.env),
  });

  // The default is a directory beside the code. Where no disk outlives the
  // daemon, everything written there would be lost, if it can be written at all.
  const storage = storageFromEnv(process.env, { requireExplicit: !config.SPOOL_ENABLED });
  console.error(
    `storage: ${process.env.TSUZURI_STORAGE ?? "file://./data"} (cwd ${process.cwd()})`,
  );
  const { subscriptions, itemStates, tagging, derived, collector, loads, preview } =
    createIngestion({
      sql,
      storage,
      fetcher,
      config,
      log: (message) => console.error(message),
      signal,
      loadSignal,
      marks,
    });

  // Reads the subscription list from storage, records the ones that so far exist
  // only in PostgreSQL, and brings `sources` in line. Reading and searching work
  // without it, so a storage that is down does not stop the daemon: everything
  // that needs the list reads it again.
  try {
    await subscriptions.list();
  } catch (error) {
    console.error("subscriptions could not be read from storage:", error);
  }

  if (marks) {
    // Not tolerated like the storage: with a spool, but no directory to write it
    // to, or with marks in it that cannot be read, reads and stars would be lost
    // one by one.
    await itemStates.start();
    await tagging.start();
    try {
      await itemStates.open();
    } catch (error) {
      console.error("item state could not be compared with storage:", error);
    }
    try {
      await tagging.open();
    } catch (error) {
      console.error("tags could not be compared with storage:", error);
    }
  }

  // Switching from direct ingest: without this every feed is refetched with no
  // validators. The state has one writer, so not when that is another collector.
  if (config.COLLECTOR_ENABLED) {
    try {
      const entries = toSeedEntries(await db.select().from(sources));
      // Whoever is fetching has done this when it started.
      const seeded = await seedState(storage, entries, async (write) => {
        const run = await ifFree(sql, "collector", write);
        return run.done && run.result;
      });
      if (seeded) console.error("seeded _state/collector.json from the sources table");
    } catch (error) {
      console.error("collector state could not be seeded:", error);
    }
  } else {
    console.error("not fetching (COLLECTOR_ENABLED=false); loading what tsuzuri collect writes");
  }

  /**
   * Embeddings are resolved before serving, so that /doctor tells the truth from
   * the first request. A failure here is reported and then tolerated: the reader
   * works without embeddings, and refusing to start over an optional feature
   * would be a worse outcome than starting without it.
   */
  const embeddings = createEmbeddingService({ sql, config, derived });
  try {
    await embeddings.start();
  } catch (error) {
    console.error("embeddings could not be started:", error);
  }

  /**
   * The interest profile depends on embeddings being resolved, so it starts
   * after them. A failure here is tolerated for the same reason: ranking is an
   * enrichment, and refusing to serve the reader over one is a worse outcome.
   */
  const interest = createInterestService({ sql, config, embeddings });
  try {
    await interest.start();
  } catch (error) {
    console.error("interest scoring could not be started:", error);
  }

  /**
   * Clustering consults embeddings when they are ready and works without them,
   * so it starts after them and tolerates failing the same way.
   */
  const clustering = createClusteringService({ sql, config, embeddings });
  try {
    await clustering.start();
  } catch (error) {
    console.error("clustering could not be started:", error);
  }

  /**
   * The chat model, resolved once.
   *
   * A half-configured provider is a startup error rather than silence, and the
   * configuration schema has already refused a missing base URL or model and a
   * base URL that is not a URL, so what remains here is a model this daemon can
   * name. The point of building it here is that /doctor can report the model it
   * will use from the first request.
   */
  const chat = createChatProvider({
    provider: config.CHAT_PROVIDER,
    baseUrl: config.CHAT_BASE_URL,
    apiKey: config.CHAT_API_KEY,
    model: config.CHAT_MODEL,
    requestTimeoutMs: config.CHAT_REQUEST_TIMEOUT_MS,
  });

  /**
   * Enrichment starts last: it spends on the ranking the other two produce, so
   * running it before them would mean paying for articles nothing had ordered.
   */
  const enrichment = createEnrichmentService({ sql, config, interest, provider: chat, derived });
  try {
    await enrichment.start();
  } catch (error) {
    console.error("enrichment could not be started:", error);
  }

  return {
    db,
    sql,
    subscriptions,
    itemStates,
    tagging,
    collector,
    loads,
    preview,
    embeddings,
    interest,
    clustering,
    enrichment,

    /** After the last of the work: stop what loops, then let go of PostgreSQL. */
    async stop(): Promise<void> {
      await enrichment.stop();
      await interest.stop();
      await clustering.stop();
      await embeddings.stop();
      await close();
    },
  };
}
