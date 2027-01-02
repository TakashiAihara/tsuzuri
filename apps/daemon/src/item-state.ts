import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  foldItemStates,
  type ItemState,
  type ItemStateEvent,
  type ItemStateKind,
  sha256,
} from "@tsuzuri/core";
import {
  DEFAULT_USER_ID,
  itemStateIsEmpty,
  readItemStates,
  replaceItemStates,
  writeItemStates,
} from "@tsuzuri/db";
import {
  appendItemStateEvents,
  hasItemStateEvents,
  readItemStateEvents,
  type Storage,
} from "@tsuzuri/store";
import type postgres from "postgres";

import { createSpool, createWriteThrough } from "./spool.ts";

/**
 * What a person marked: read, starred, skipped. The one place in the daemon
 * that changes item_state.
 *
 * The events in storage are the record and item_state is what they add up to.
 * Unlike a subscription, a mark does not wait for storage: it is one of many
 * and made by a click. Its event goes to a file on local disk (the spool) and
 * the row to PostgreSQL before the request is answered, and what has gathered
 * in the spool is written to storage as one object at most once a minute.
 *
 * Without a disk to spool to, it does wait for storage. See createWriteThrough().
 */

export type ItemStatesDeps = {
  sql: postgres.Sql;
  storage: Storage;
  /** Where events wait for storage. On a disk that outlives the process. */
  spoolDir: string;
  /** False when there is no such disk: each change then goes to storage right away. */
  spooled?: boolean;
  log: (message: string) => void;
  now?: () => Date;
  flushIntervalMs?: number | undefined;
};

/** What to change. A mark that is left out stays as it is. */
export type ItemStateChange = {
  read?: boolean | undefined;
  starred?: boolean | undefined;
  skipped?: boolean | undefined;
};

/** A mark was refused because storage may hold older ones that are not shown yet. */
export class ItemStatesNotReadyError extends Error {}

export type ItemStates = ReturnType<typeof createItemStates>;

const FLUSH_INTERVAL_MS = 60_000;

export function createItemStates(deps: ItemStatesDeps) {
  const { sql, storage, log } = deps;
  const now = deps.now ?? (() => new Date());
  const flushIntervalMs = deps.flushIntervalMs ?? FLUSH_INTERVAL_MS;
  // Named after the storage, so that a daemon started on another one from the
  // same directory neither takes these events there nor drops them.
  const { spoolDir, spooled = true } = deps;
  const spoolName = `item-state-${sha256(storage.describe()).slice(0, 12)}.jsonl`;
  const spool = spooled ? createSpool(join(spoolDir, spoolName)) : createWriteThrough(storage, now);

  /**
   * Two queues. `local` holds what touches the spool or item_state, and never
   * waits for storage: a click must not. `remote` holds what reads or writes
   * the events in storage, and queues its own local parts. So while something
   * in `remote` runs, no event leaves the spool but by its hand.
   *
   * Without a spool `local` does wait for storage, and with it the next click.
   */
  const local = createQueue();
  const remote = createQueue();

  let loaded = false;
  /** False while an event in the spool may be missing from item_state. */
  let shown = false;
  /** Without a spool: what is in storage although its commit failed. */
  let unshown: ItemStateEvent[] = [];
  let opened = false;
  /** How many of the oldest events in the spool are in storage already. */
  let written = 0;

  /** In `local`. Take up what the last process did not get to storage. */
  const readySpool = async (): Promise<void> => {
    if (!loaded) {
      await spool.load();
      await reportOtherSpools();
      loaded = true;
    }
    if (shown) return;
    schedule();
    // The process may have ended, or the commit failed, between recording an
    // event and showing it.
    if (await mayLackEverything()) return;
    await sql.begin((tx) => show(tx, [...spool.pending(), ...unshown]));
    unshown = [];
    shown = true;
  };

  /**
   * An empty table may be a new one that storage has marks for. Nothing is
   * written to it before settle() has filled it: with a single row in it,
   * nobody could tell any more that the rest is missing.
   */
  const mayLackEverything = async (): Promise<boolean> => !opened && (await itemStateIsEmpty(sql));

  /**
   * Marks left for a storage that is gone would wait for ever: one whose
   * directory was moved, say. Which storage they belong to now is for a person
   * to know, so they are only pointed out.
   */
  const reportOtherSpools = async (): Promise<void> => {
    // Without a spool there is usually no directory either. What cannot be read
    // is no reason not to start then, but there may be marks in it.
    const unlessSpooled = (path: string) => (error: NodeJS.ErrnoException) => {
      if (spooled) throw error;
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        log(`cannot tell whether ${path} holds marks from before: ${error.message}`);
      }
      return null;
    };
    const names = (await readdir(spoolDir).catch(unlessSpooled(spoolDir))) ?? [];
    for (const name of names) {
      if ((spooled && name === spoolName) || !/^item-state-[0-9a-f]{12}\.jsonl$/.test(name))
        continue;
      const path = join(spoolDir, name);
      const file = await stat(path).catch(unlessSpooled(path));
      if (!file || file.size === 0) continue;
      if (name === spoolName) {
        log(
          `${path} holds marks that are not in ${storage.describe()} yet, and SPOOL_ENABLED is false; ` +
            "start the daemon once with SPOOL_ENABLED=true to write them",
        );
        continue;
      }
      log(
        `${path} holds marks that were made with another TSUZURI_STORAGE and are not in it yet; ` +
          `if it is this one under a new name, stop the daemon, append the file to ${spoolName}, delete it, start the daemon${spooled ? "" : " once with SPOOL_ENABLED=true"} and run tsuzuri rebuild`,
      );
    }
  };

  /** Bring item_state up to date with events it may not include yet. */
  const show = async (tx: postgres.TransactionSql, events: ItemStateEvent[]): Promise<void> => {
    if (events.length === 0) return;
    const known = await readItemStates(tx, [...new Set(events.map((event) => event.itemId))]);
    await writeItemStates(tx, foldItemStates(events, known));
  };

  /** In `remote`. Write item_state anew from every event there is. */
  const project = async (): Promise<number> => {
    // Read before `local`, so that no click waits for it: what is marked in the
    // meantime is still in the spool. Without a spool it would be in neither.
    const before = spooled ? await readItemStateEvents(storage) : null;
    return local(async () => {
      const events = before ?? (await readItemStateEvents(storage));
      const all = [...events, ...spool.pending()];
      const states = foldItemStates(all);
      const recorded = new Set(all.map(markOf));
      const lost = (await readItemStates(sql))
        .flatMap(asEvents)
        .filter((event) => !recorded.has(markOf(event)));
      await sql.begin((tx) => replaceItemStates(tx, states));
      // Nobody asked for this, so it is not left unsaid.
      if (lost.length > 0) {
        log(`dropped ${lost.length} reads, stars and skips: in PostgreSQL but not in storage`);
      }
      return states.length;
    });
  };

  /**
   * In `remote`. Settle, once, whether storage or PostgreSQL has marks the
   * other lacks. Comes before the first flush: after it, storage holding
   * events would no longer mean that the older marks are among them.
   */
  const settle = async (): Promise<void> => {
    await local(readySpool);
    if (opened) return;
    const recorded = await hasItemStateEvents(storage);
    if (await itemStateIsEmpty(sql)) {
      if (recorded || spool.pending().length > 0) {
        log(`item_state was empty: restored the marks on ${await project()} items`);
      }
    } else if (!recorded) {
      // The first start with events: marks made before them are only here.
      const before = (await readItemStates(sql)).flatMap(asEvents);
      // Those made since are in the spool and go with the flush.
      const spooled = new Set(spool.pending().map(actionOf));
      const [first, ...rest] = before.filter((event) => !spooled.has(actionOf(event)));
      if (first) {
        await appendItemStateEvents(storage, [first, ...rest], now());
        log(`recorded ${rest.length + 1} existing reads, stars and skips in storage`);
      }
    }
    opened = true;
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const schedule = (): void => {
    if (timer || stopped || spool.pending().length + unshown.length === 0) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch((error: unknown) => {
        log(`flushing to ${storage.describe()} failed, trying again: ${describe(error)}`);
        schedule();
      });
    }, flushIntervalMs);
    timer.unref?.();
  };

  const dropWritten = async (): Promise<void> => {
    if (written === 0) return;
    await local(() => spool.drop(written));
    written = 0;
  };

  const flush = (): Promise<void> =>
    remote(async () => {
      await settle();
      // A flush that wrote its events and then could not take them out.
      await dropWritten();
      // In `local`, where no mark is half way. One whose commit fails after its
      // event was taken here would leave the spool without ever being shown.
      const [first, ...rest] = await local(async () => {
        await readySpool();
        return spool.pending();
      });
      if (!first) return;
      // A write that failed may still have arrived, and then the same events
      // are written twice. They keep their ids and times, so they add up to
      // the same.
      await appendItemStateEvents(storage, [first, ...rest], now());
      written = rest.length + 1;
      await dropWritten();
      // Those marked while it was being written.
      schedule();
    });

  const open = async (): Promise<void> => {
    if (!opened) await remote(settle);
  };

  /**
   * Decide on marks from what is known about these items, record one event for
   * each and show them. All of them or none.
   */
  const record = async (
    itemIds: string[],
    decide: (known: ItemState[]) => Mark[],
  ): Promise<Mark[]> => {
    // The one case in which a mark waits for storage. Without a spool every one
    // does, and the first must not get there before the marks from before there
    // were events: see settle().
    if (!spooled || (await mayLackEverything())) {
      await open().catch((error: unknown) => {
        throw new ItemStatesNotReadyError(
          `nothing can be marked before earlier marks were looked for in ${storage.describe()}: ${describe(error)}`,
          { cause: error },
        );
      });
    }
    return local(async () => {
      await readySpool();
      let marks: Mark[] = [];
      try {
        await sql.begin(async (tx) => {
          const known = (await readItemStates(tx, itemIds)).filter(
            (state) => state.userId === DEFAULT_USER_ID,
          );
          marks = decide(known);
          if (marks.length === 0) return;
          // The last event decides, so a clock that stepped back must not put
          // these before what is already recorded about the same items.
          const last = known.reduce((max, state) => Math.max(max, state.updatedAt.getTime()), 0);
          const at = new Date(Math.max(now().getTime(), last + 1));
          const events = marks.map(
            ({ itemId, kind }): ItemStateEvent => ({
              eventId: crypto.randomUUID(),
              at,
              kind,
              userId: DEFAULT_USER_ID,
              itemId,
            }),
          );
          await writeItemStates(tx, foldItemStates(events, known));
          // Last, so that an event is recorded only for a change PostgreSQL
          // takes, and shown only once it is recorded.
          await spool.append(events);
          if (!spooled) unshown = events;
        });
        unshown = [];
      } catch (error) {
        // It may be recorded all the same, when the commit is what failed. The
        // next mark or flush then shows it.
        shown = false;
        schedule();
        throw error;
      }
      schedule();
      return marks;
    });
  };

  return {
    /**
     * Take up the spool. Throws when it cannot be used, which would otherwise
     * show only once somebody marks something.
     */
    start: (): Promise<void> => local(readySpool),

    /** Make sure item_state is not missing marks that storage has, or the reverse. */
    open,

    /**
     * Record a change to an item and show it.
     *
     * `story` is the other reports of the same story. The read is carried to
     * them and nothing else is, one event for each: which items make up a story
     * is derived and may be different after a rebuild, so the event says which
     * ones were marked. One that is read already stays as it is and keeps its
     * own time.
     */
    mark: async (itemId: string, change: ItemStateChange, story: string[] = []): Promise<void> => {
      await record([itemId, ...story], (known) => {
        const marks: Mark[] = kindsOf(change).map((kind) => ({ itemId, kind }));
        if (change.read !== undefined) {
          const read = readIds(known);
          for (const id of story) {
            if (change.read && read.has(id)) continue;
            marks.push({ itemId: id, kind: change.read ? "read" : "unread" });
          }
        }
        return marks;
      });
    },

    /**
     * Mark many items read, or unread again, and answer with the ones it
     * changed. Those that are already so keep the time they have, so marking
     * the answer unread takes back this change and none before it.
     */
    markRead: async (itemIds: string[], read: boolean): Promise<string[]> => {
      const marks = await record(itemIds, (known) => {
        const already = readIds(known);
        return [...new Set(itemIds)]
          .filter((id) => already.has(id) !== read)
          .map((itemId) => ({ itemId, kind: read ? "read" : "unread" }));
      });
      return marks.map((mark) => mark.itemId);
    },

    /** Write what is waiting to storage. */
    flush,

    /** Write item_state anew from storage and what is waiting to go there. */
    rebuild: (): Promise<void> =>
      remote(async () => {
        await settle();
        await project();
      }),

    /** The last flush. What storage does not take stays in the spool. */
    stop: async (): Promise<void> => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await flush();
    },
  };
}

/** What one event says about one item. */
type Mark = { itemId: string; kind: ItemStateKind };

function readIds(states: ItemState[]): Set<string> {
  return new Set(states.filter((state) => state.readAt).map((state) => state.itemId));
}

function kindsOf(change: ItemStateChange): ItemStateKind[] {
  const kinds: ItemStateKind[] = [];
  if (change.read !== undefined) kinds.push(change.read ? "read" : "unread");
  if (change.starred !== undefined) kinds.push(change.starred ? "star" : "unstar");
  if (change.skipped !== undefined) kinds.push(change.skipped ? "skip" : "unskip");
  return kinds;
}

/** The events that would have led to a state recorded before there were any. */
function asEvents(state: ItemState): ItemStateEvent[] {
  const { userId, itemId } = state;
  const marks = [
    ["read", state.readAt],
    ["star", state.starredAt],
    ["skip", state.skippedAt],
  ] as const;
  return marks.flatMap(([kind, at]) =>
    at ? [{ eventId: crypto.randomUUID(), at, kind, userId, itemId }] : [],
  );
}

/** The mark an event sets or takes back. */
function markOf({ userId, itemId, kind }: ItemStateEvent): string {
  return `${userId} ${itemId} ${kind.replace(/^un/, "")}`;
}

/** What an event says, whichever id it was given. */
function actionOf({ userId, itemId, kind, at }: ItemStateEvent): string {
  return `${userId} ${itemId} ${kind} ${at.getTime()}`;
}

/** Runs what it is given one at a time, in order. A failure stops only its own. */
function createQueue() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = last.then(work);
    last = result.catch(() => undefined);
    return result;
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
