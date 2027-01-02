import {
  databaseTime,
  discardEmbeddingsUntil,
  discardEnrichmentsUntil,
  forgetLoadedObjects,
  hasSuggestions,
  loadEmbeddings,
  loadEnrichments,
  loadedKeys,
  loadItemTags,
  markLoaded,
  prunableEnrichments,
  readEmbeddingModel,
  recountSuggestions,
  takeEmbeddings,
  takeEnrichments,
  takeItemTags,
  waitingForStorage,
} from "@tsuzuri/db";
import {
  type DerivedKeys,
  type DiscardedEnrichments,
  discardEmbeddings,
  discardEnrichments,
  type EmbeddingSpace,
  embeddingsPrefix,
  listDerived,
  readEmbeddings,
  readEnrichments,
  readItemTags,
  type Storage,
  UnreadableObjectError,
  writeEmbeddings,
  writeEnrichments,
  writeItemTags,
} from "@tsuzuri/store";
import type postgres from "postgres";

import { ifFree, whenFree } from "./lock.ts";

/**
 * What the models made of the articles: summaries, the tags they attached and
 * embeddings. Kept in storage, so that a new database gets them from there and
 * nobody pays for them twice.
 *
 * PostgreSQL has them first. Storage gets what has gathered there once the
 * oldest of it has waited a while, since an object for every answer would be
 * thousands. Should PostgreSQL be lost before that, the models are asked again.
 */

/** Just under an hour, so that a round every hour writes what the one before it made. */
const WAIT_MS = 45 * 60_000;
/** Rows in one object. An embedding is 4 KB there, and a summary less than one. */
const ROWS = { enrichments: 5_000, itemTags: 50_000, embeddings: 1_000 };
/** Objects read ahead of the one being written to PostgreSQL. */
const READ_AHEAD = 4;

export type DerivedDeps = {
  sql: postgres.Sql;
  storage: Storage;
  log: (message: string) => void;
  now?: () => Date;
  /** Ends loading and writing between two objects. What is left is done next time. */
  signal?: AbortSignal | undefined;
};

export type Derived = ReturnType<typeof createDerived>;

export function createDerived(deps: DerivedDeps) {
  const { sql, storage, log, signal } = deps;
  const now = deps.now ?? (() => new Date());

  /** Whether PostgreSQL has what storage has, as far as it has the articles. */
  let caughtUp = false;
  /** Whether a load has to look at storage. */
  let unfinished = true;

  type Applied = { rows: number; missing: number };
  type Apply = (tx: postgres.TransactionSql) => Promise<Applied>;

  /**
   * Put these objects into PostgreSQL. False when there is more to do. An object
   * that makes no sense, to this or to PostgreSQL, is left out and named, at
   * the latest with the next start, which tries it again. The others are worth
   * having without it.
   */
  const loadObjects = async (
    keys: readonly string[],
    read: (key: string) => Promise<Apply>,
    allItems: boolean,
    giveUp = signal,
  ): Promise<{ done: boolean; rows: number }> => {
    const total = { done: true, rows: 0 };
    for (let start = 0; start < keys.length; start += READ_AHEAD) {
      const some = keys.slice(start, start + READ_AHEAD);
      const readable = await Promise.all(
        some.map((key) =>
          read(key).catch((error: unknown) => {
            if (!(error instanceof UnreadableObjectError)) throw error;
            log(`${error.message}; left out`);
            return null;
          }),
        ),
      );
      for (const [index, apply] of readable.entries()) {
        if (giveUp?.aborted) return { ...total, done: false };
        if (!apply) continue;
        const key = some[index] as string;
        try {
          const { rows, missing } = await sql.begin(async (tx) => {
            const applied = await apply(tx);
            // Without the articles they are about there is nothing to put them
            // on. When more articles are to come, so is this object again.
            if (applied.missing === 0 || allItems) await markLoaded(tx, key, applied.rows);
            return applied;
          });
          total.rows += rows - missing;
          if (missing > 0 && !allItems) total.done = false;
        } catch (error) {
          if (!isAboutData(error)) throw error;
          log(`${key}: PostgreSQL does not take it: ${describe(error)}; left out`);
        }
      }
    }
    return total;
  };

  const enrichmentsIn = async (key: string): Promise<Apply> => {
    const { rows, discarded } = await readEnrichments(storage, key);
    return async (tx) => {
      await discardEnrichmentsUntil(tx, discarded);
      return { rows: rows.length, ...(await loadEnrichments(tx, rows)) };
    };
  };
  const itemTagsIn = async (key: string): Promise<Apply> => {
    const rows = await readItemTags(storage, key);
    return async (tx) => ({ rows: rows.length, ...(await loadItemTags(tx, rows)) });
  };
  const embeddingsIn =
    (space: EmbeddingSpace) =>
    async (key: string): Promise<Apply> => {
      const { rows, discardedAt } = await readEmbeddings(storage, key, space.dimensions);
      const place = embeddingsPrefix(space);
      return async (tx) => {
        if (discardedAt) await discardEmbeddingsUntil(tx, place, discardedAt);
        return { rows: rows.length, ...(await loadEmbeddings(tx, place, rows)) };
      };
    };

  /** Those of these objects that PostgreSQL does not have. */
  const pendingOf = async (keys: readonly string[]): Promise<string[]> => {
    const loaded = await loadedKeys(sql);
    return keys.filter((key) => !loaded.has(key));
  };
  const under = (space: EmbeddingSpace, keys: readonly string[]) =>
    keys.filter((key) => key.startsWith(embeddingsPrefix(space)));

  /** As the loader, which is alone. So the model stays the one that this reads. */
  const loadEmbeddingObjects = async (
    keys: readonly string[],
    allItems: boolean,
    giveUp?: AbortSignal,
  ) => {
    const space = await readEmbeddingModel(sql);
    if (!space) return { done: true, rows: 0 };
    return loadObjects(await pendingOf(under(space, keys)), embeddingsIn(space), allItems, giveUp);
  };

  /** The models and prompts of answers that storage has and PostgreSQL does not. */
  const combinationsToCome = async (): Promise<DiscardedEnrichments[]> => {
    const found = new Map<string, DiscardedEnrichments>();
    for (const key of await pendingOf((await listDerived(storage)).enrichments)) {
      const { rows } = await readEnrichments(storage, key).catch((error: unknown) => {
        if (error instanceof UnreadableObjectError) return { rows: [] };
        throw error;
      });
      for (const { model, promptVersion, createdAt: at } of rows) {
        const id = JSON.stringify([model, promptVersion]);
        const known = found.get(id);
        if (!known || known.at < at) found.set(id, { model, promptVersion, at });
      }
    }
    return [...found.values()];
  };

  const load = async (keys: DerivedKeys, allItems: boolean): Promise<void> => {
    const tags = await loadObjects(await pendingOf(keys.itemTags), itemTagsIn, allItems);
    const enrichments = await loadObjects(
      await pendingOf(keys.enrichments),
      enrichmentsIn,
      allItems,
    );
    // Also when a load before this one got to the answers and no further.
    if (enrichments.rows > 0 || !(await hasSuggestions(sql))) await recountSuggestions(sql);
    const embeddings = await loadEmbeddingObjects(keys.embeddings, allItems);

    const count = enrichments.rows + embeddings.rows + tags.rows;
    if (count > 0) {
      log(
        `loaded ${enrichments.rows} answers, ${tags.rows} tags and ${embeddings.rows} embeddings`,
      );
    }
    unfinished = !(tags.done && enrichments.done && embeddings.done);
    if (!signal?.aborted) caughtUp = true;
  };

  /**
   * Answers and the tags they led to, in one go: an article with an answer is
   * not asked about again, so a tag that is missing beside it stays missing. An
   * answer is written to PostgreSQL after its tags, and taken from there before.
   */
  const writeAnswers = (): Promise<number> =>
    sql.begin(async (tx) => {
      const answers = await takeEnrichments(tx, ROWS.enrichments);
      const tags = await takeItemTags(tx);
      for (let start = 0; start < tags.length; start += ROWS.itemTags) {
        const some = tags.slice(start, start + ROWS.itemTags);
        await markLoaded(tx, await writeItemTags(storage, some, now()), some.length);
      }
      if (answers.length > 0) {
        await markLoaded(tx, await writeEnrichments(storage, answers, now()), answers.length);
      }
      return answers.length + tags.length;
    });
  const writeVectors = (): Promise<number> =>
    sql.begin(async (tx) => {
      const taken = await takeEmbeddings(tx, ROWS.embeddings);
      if (!taken || taken.rows.length === 0) return 0;
      const { space, rows } = taken;
      await markLoaded(tx, await writeEmbeddings(storage, space, rows, now()), rows.length);
      return rows.length;
    });
  /** Object after object, until there is nothing left. Rolled back where the storage fails. */
  const writeAll = async (write: () => Promise<number>): Promise<void> => {
    while (!signal?.aborted && (await write()) > 0);
  };

  /** Once something is due, everything is. */
  const writeDue = async (): Promise<void> => {
    const waiting = await waitingForStorage(sql);
    const due = (["enrichments", "itemTags", "embeddings"] as const).some(
      (kind) => waiting[kind].rows >= ROWS[kind] || waiting[kind].ageMs >= WAIT_MS,
    );
    if (!due) return;
    await writeAll(writeAnswers);
    await writeAll(writeVectors);
  };

  return {
    /**
     * Whether PostgreSQL has what storage has. Before that, an article without a
     * summary or an embedding may only look as if it had none.
     */
    isCaughtUp: (): boolean => caughtUp,

    /**
     * Run a load of articles, and load what the models made of them. Listed
     * before the articles are: every row is then about one that was there.
     *
     * Once all is loaded the only one to add to it is this database, and nothing
     * is listed any more. `again` is for a rebuild.
     */
    async around<T>(
      again: boolean,
      loadItems: () => Promise<{ result: T; allItems: boolean }>,
    ): Promise<T> {
      if (!again && !unfinished) return (await loadItems()).result;
      // An article that arrives now may be one that storage has something about.
      caughtUp = false;
      unfinished = true;
      let keys: DerivedKeys | null = null;
      // Reading does not depend on it, and the next load tries again.
      const tolerate = (error: unknown) =>
        log(`what the models made could not be loaded: ${describe(error)}`);
      try {
        keys = await listDerived(storage);
      } catch (error) {
        tolerate(error);
      }
      const { result, allItems } = await loadItems();
      if (keys) await load(keys, allItems).catch(tolerate);
      return result;
    },

    /** Write to storage what has waited long enough, unless another process is at it. */
    flush: async (): Promise<void> => {
      await ifFree(sql, "derived", writeDue);
    },
    /** Write all of it. */
    flushAll: (): Promise<void> =>
      whenFree(sql, "derived", async () => {
        await writeAll(writeAnswers);
        await writeAll(writeVectors);
      }),

    /**
     * Delete every answer that is not from one of these, for good. Recorded in
     * storage first: one that is gone here and comes back was not deleted. That
     * goes for those that are still to be loaded, too.
     */
    prune: (
      keep: ReadonlyArray<{ model: string; promptVersion: string }>,
      giveUp?: AbortSignal,
    ): Promise<number> =>
      whenFree(
        sql,
        "derived",
        async () => {
          const going = await prunableEnrichments(sql, keep, await combinationsToCome());
          if (going.length === 0) return 0;
          const key = await discardEnrichments(storage, going, now());
          return sql.begin(async (tx) => {
            await markLoaded(tx, key, 0);
            return discardEnrichmentsUntil(tx, going);
          });
        },
        giveUp,
      ),

    /**
     * Start over with the embeddings; `clear` empties the table and records the
     * model. With a model that has embedded everything it means that those are
     * not wanted any more. With another one, or one that was being switched to,
     * storage may hold embeddings from it, which are then loaded.
     *
     * Alone with the loader as well, which would go on with the old model's.
     *
     * Answers whether the rest may be embedded now. Not while there is something
     * in storage that did not get here.
     */
    restartEmbeddings: (
      space: EmbeddingSpace,
      clear: () => Promise<void>,
      giveUp?: AbortSignal,
    ): Promise<boolean> =>
      whenFree(
        sql,
        ["loader", "derived"],
        async () => {
          const place = embeddingsPrefix(space);
          const before = await readEmbeddingModel(sql);
          const inUse = before !== null && embeddingsPrefix(before) === place;
          // Before anything is thrown away, for a storage that does not answer.
          const stored = under(space, (await listDerived(storage)).embeddings);
          const anew = inUse && (await pendingOf(stored)).length === 0;
          if (anew) {
            const at = await databaseTime(sql);
            const key = await discardEmbeddings(storage, space, at);
            await sql.begin(async (tx) => {
              await markLoaded(tx, key, 0);
              await discardEmbeddingsUntil(tx, place, at);
            });
          } else {
            await writeAll(writeVectors);
          }
          await clear();
          if (!anew) await forgetLoadedObjects(sql, place);
          if (anew || stored.length === 0) return true;
          const wasCaughtUp = caughtUp;
          caughtUp = false;
          unfinished = true;
          // What fails from here on is made up for by the next load. Failing the
          // reindex would have somebody ask for it again.
          const loaded = await loadEmbeddingObjects(stored, false, giveUp).catch(
            (error: unknown) => {
              log(`embeddings that this model made before could not be loaded: ${describe(error)}`);
              return null;
            },
          );
          if (!loaded || giveUp?.aborted) return false;
          log(`loaded ${loaded.rows} embeddings that this model made before`);
          // There may be answers that are still to come.
          caughtUp = wasCaughtUp;
          return true;
        },
        giveUp,
      ),
  };
}

/**
 * Whether PostgreSQL refused a value, which it will do again, and not because
 * it is going away or busy. SQLSTATE classes 22 and 23.
 */
function isAboutData(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : null;
  return typeof code === "string" && /^2[23][0-9A-Z]{3}$/.test(code);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
