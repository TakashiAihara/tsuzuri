import {
  createEmbeddingProvider,
  type EmbeddingProvider,
  probeDimensions,
  toVectorLiteral,
} from "@tsuzuri/core";
import {
  type EmbeddingCounts,
  embeddingCounts,
  ensureItemEmbeddings,
  readEmbeddingModel,
  rebuildItemEmbeddings,
  writeEmbeddingModel,
} from "@tsuzuri/db";
import type postgres from "postgres";

import type { Config } from "../config.ts";
import type { Derived } from "../derived.ts";
import { ifFree, whenFree } from "../lock.ts";
import {
  type EmbedPassResult,
  type EmbedWorker,
  runEmbedPass,
  startEmbedWorker,
} from "./embed-worker.ts";
import { decideEmbeddingState, describeMismatch, type EmbeddingState } from "./embedding-state.ts";

/**
 * Owns everything about the embedding feature at runtime: which model is
 * active, whether the worker should be running, and the one operation that
 * destroys vectors.
 *
 * Kept apart from ingest on purpose. Nothing here can prevent an article being
 * stored, which is what makes it safe for the whole feature to be absent.
 */

export type EmbeddingStatus = {
  state: EmbeddingState["status"];
  provider: string | null;
  model: string | null;
  dimensions: number | null;
  /** Set when state is "mismatch", explaining what to do about it. */
  message?: string;
  reindexing: boolean;
  /**
   * Why the last rebuild stopped, when it did not finish.
   *
   * A rebuild runs detached from the request that asked for it, so without
   * this a failure is visible only in the daemon's log: status would flip
   * reindexing back to false and every caller would read that as success.
   */
  lastReindexError: string | null;
  counts: EmbeddingCounts;
};

/**
 * A query embedded for search, or the reason it could not be.
 *
 * The reason is carried rather than collapsed to null because /search has to
 * tell a caller why it degraded. "No results" and "no results, and half the
 * search was switched off" are different answers, and a caller cannot tell them
 * apart from an empty list.
 */
export type QueryEmbedding =
  | { status: "ok"; vector: string }
  | { status: "unavailable"; reason: string };

export type EmbeddingService = {
  /** Resolve state, initialising on first enablement, and start the worker if ready. */
  start: () => Promise<void>;
  stop: () => Promise<void>;
  /** One pass over what has no vector yet, for a daemon without loops. Null when there is no model. */
  runPass: (signal?: AbortSignal) => Promise<EmbedPassResult | null>;
  status: () => Promise<EmbeddingStatus>;
  /** The provider, only when vectors may actually be produced or queried. */
  activeProvider: () => { provider: EmbeddingProvider; dimensions: number } | null;
  /** Embed a search query, or explain why the vector arm cannot run. */
  embedQuery: (text: string) => Promise<QueryEmbedding>;
  reindex: (options: { model: string }) => Promise<void>;
};

export function createEmbeddingService(deps: {
  sql: postgres.Sql;
  config: Config;
  derived: Pick<Derived, "isCaughtUp" | "restartEmbeddings">;
}): EmbeddingService {
  const { sql, config, derived } = deps;

  const provider = createEmbeddingProvider({
    provider: config.EMBEDDING_PROVIDER,
    baseUrl: config.EMBEDDING_BASE_URL,
    apiKey: config.EMBEDDING_API_KEY,
    model: config.EMBEDDING_MODEL,
    dimensions: config.EMBEDDING_DIMENSIONS,
    requestTimeoutMs: config.EMBEDDING_REQUEST_TIMEOUT_MS,
  });

  const configured = provider ? { provider: provider.id, model: provider.model } : null;

  let state: EmbeddingState = { status: "disabled" };
  let dimensions: number | null = null;
  let worker: EmbedWorker | null = null;
  let reindexing = false;
  let lastReindexError: string | null = null;
  /** In-flight rebuild, so stop() can wait for it instead of racing it. */
  let running: Promise<void> | null = null;
  /** Set once stop() has been called, so nothing starts the worker again. */
  let stopped = false;
  /** Ends the waiting for a pass in another process. */
  const giveUp = new AbortController();

  const workerOptions = (active: EmbeddingProvider) => ({
    sql,
    provider: active,
    batchSize: config.EMBEDDING_BATCH_SIZE,
    concurrency: config.EMBEDDING_CONCURRENCY,
    maxInputChars: config.EMBEDDING_MAX_INPUT_CHARS,
    isReady: derived.isCaughtUp,
  });

  /**
   * First enablement: ask the provider how wide its vectors are, then build the
   * column to fit. This is the only moment the dimension is decided.
   */
  async function initialise(active: EmbeddingProvider): Promise<void> {
    await whenFree(sql, "embeddings", async () => {
      // Another process may have done it in the meantime.
      state = decideEmbeddingState(configured, await readEmbeddingModel(sql));
      if (state.status !== "uninitialised") return;
      const probed = await probeDimensions(active);
      await ensureItemEmbeddings(sql, probed);
      await writeEmbeddingModel(sql, {
        provider: active.id,
        model: active.model,
        dimensions: probed,
      });
      console.error(`embeddings enabled: ${active.id}/${active.model}, ${probed} dimensions`);
      state = { status: "ready", configured: state.configured, dimensions: probed };
    });
  }

  async function resolve(): Promise<void> {
    state = decideEmbeddingState(configured, await readEmbeddingModel(sql));
    if (state.status === "uninitialised" && provider) await initialise(provider);

    if (state.status === "ready") {
      dimensions = state.dimensions;
      // A record can exist while the table does not, if a rebuild was
      // interrupted between the two. Cheap to assert, and it makes the restart
      // path self-healing.
      await ensureItemEmbeddings(sql, state.dimensions);
    } else {
      dimensions = null;
    }

    if (state.status === "mismatch") console.error(describeMismatch(state));
  }

  function startWorker(): void {
    if (!config.LOOPS_ENABLED || stopped || state.status !== "ready" || !provider || worker) return;
    worker = startEmbedWorker(workerOptions(provider));
  }

  async function stopWorker(): Promise<void> {
    if (!worker) return;
    worker.stop();
    await worker.done;
    worker = null;
  }

  return {
    async start() {
      await resolve();
      startWorker();
    },

    async stop() {
      // Before stopWorker(), so that a reindex finishing concurrently cannot
      // start a fresh worker from its finally block and outlive shutdown.
      stopped = true;
      giveUp.abort();
      // A rebuild checks this flag between passes, so awaiting it here is
      // bounded by one pass. Without the wait, shutdown closes the connection
      // pool underneath a backfill that is still writing.
      await running?.catch(() => {});
      await stopWorker();
    },

    async runPass(signal) {
      if (state.status !== "ready" || !provider) return null;
      const options = { ...workerOptions(provider), ...(signal ? { signal } : {}) };
      // Somebody's reindex is at it, and gets to these articles as well.
      const run = await ifFree(sql, "embeddings", () => runEmbedPass(options));
      return run.done ? run.result : { embedded: 0, failed: 0, idle: true };
    },

    activeProvider() {
      if (state.status !== "ready" || !provider || dimensions === null) return null;
      return { provider, dimensions };
    },

    async embedQuery(text) {
      if (state.status === "disabled") {
        return { status: "unavailable", reason: "no embedding model is configured" };
      }
      if (state.status === "mismatch") {
        return { status: "unavailable", reason: describeMismatch(state) };
      }
      if (state.status !== "ready" || !provider) {
        return { status: "unavailable", reason: "embeddings are still initialising" };
      }

      try {
        const [vector] = await provider.embed([text]);
        if (!vector) {
          return { status: "unavailable", reason: "the provider returned no vector" };
        }
        return { status: "ok", vector: toVectorLiteral(vector) };
      } catch (error) {
        // A provider that is down degrades search to full text rather than
        // failing it. Losing paraphrase matching is worse than nothing, and
        // nothing is what returning an error would give.
        return {
          status: "unavailable",
          reason: `the embedding provider could not be reached: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
    },

    async status() {
      return {
        state: state.status,
        provider: state.status === "disabled" ? null : (configured?.provider ?? null),
        model: state.status === "disabled" ? null : (configured?.model ?? null),
        dimensions,
        ...(state.status === "mismatch" ? { message: describeMismatch(state) } : {}),
        reindexing,
        lastReindexError,
        counts: await embeddingCounts(sql),
      };
    },

    /**
     * Re-embed everything into the configured model.
     *
     * The `model` argument must name the model that is already configured in
     * the environment. It does not select a model: configuration has exactly
     * one home, and a flag that also configured would be a second one that
     * disagreed with it on the next restart. What the argument buys is that a
     * command which destroys every vector cannot be run without naming what is
     * being rebuilt.
     */
    async reindex({ model }) {
      if (!provider) {
        throw new Error("no embedding provider is configured; set EMBEDDING_PROVIDER first");
      }
      if (model !== provider.model) {
        throw new Error(
          `--embedding-model ${model} does not match the configured EMBEDDING_MODEL ` +
            `(${provider.model}). Change the environment first, then run this to rebuild.`,
        );
      }
      if (reindexing) throw new Error("a reindex is already running");

      reindexing = true;
      lastReindexError = null;
      let settle: (() => void) | undefined;
      running = new Promise<void>((resolve) => {
        settle = resolve;
      });
      try {
        await stopWorker();

        const probed = await probeDimensions(provider);
        // A round that started with the old model would go on writing its
        // vectors among the new ones, and nothing could tell them apart.
        const cleared = await ifFree(sql, "round", async () => {
          const space = { provider: provider.id, model: provider.model, dimensions: probed };
          return derived.restartEmbeddings(
            space,
            async () => {
              await rebuildItemEmbeddings(sql, probed);
              await writeEmbeddingModel(sql, space);
            },
            giveUp.signal,
          );
        });
        if (!cleared.done) throw new Error("a round is running; try again when it is over");
        state = {
          status: "ready",
          configured: { provider: provider.id, model: provider.model },
          dimensions: probed,
        };
        dimensions = probed;
        giveUp.signal.throwIfAborted();

        // Otherwise the next load goes on with it, and then the worker or a round.
        while (cleared.result) {
          // Checked between passes so shutdown does not have to wait out a
          // full re-embed. What is left stays pending and the next start
          // picks it up; the rebuild is resumable by design.
          giveUp.signal.throwIfAborted();
          const pass = await whenFree(
            sql,
            "embeddings",
            () => runEmbedPass({ ...workerOptions(provider), isReady: () => true }),
            giveUp.signal,
          );
          if (pass.idle) break;
        }
      } catch (error) {
        // Whatever the stop interrupted, the reason is the stop.
        const reason = stopped ? new Error("reindex stopped before it finished") : error;
        lastReindexError = reason instanceof Error ? reason.message : String(reason);
        throw reason;
      } finally {
        reindexing = false;
        settle?.();
        running = null;
        startWorker();
      }
    },
  };
}
