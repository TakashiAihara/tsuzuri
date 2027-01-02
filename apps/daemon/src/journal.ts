import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { type EventStamp, sha256 } from "@tsuzuri/core";
import type { Storage } from "@tsuzuri/store";
import type postgres from "postgres";
import type { z } from "zod";

import { createSpool, createWriteThrough } from "./spool.ts";

/**
 * How what a person does with articles is recorded: item state and tags.
 *
 * The events in storage are the record, and the tables in PostgreSQL are what
 * they add up to. Unlike a subscription, a change does not wait for storage: it
 * is one of many and made by a click. Its events go to a file on local disk
 * (the spool) and the rows to PostgreSQL before the request is answered, and
 * what has gathered in the spool is written to storage as one object at most
 * once a minute.
 *
 * Without a disk to spool to, it does wait for storage. See createWriteThrough().
 */

export type JournalDeps = {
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

/** The events of one kind of journal, and the tables that show them. */
export type JournalKind<E extends EventStamp> = {
  /** How the name of the spool file begins. */
  name: string;
  /** What is recorded, in the plural, for messages. */
  things: string;
  line: z.ZodType<E>;
  inStorage: {
    any: (storage: Storage) => Promise<boolean>;
    read: (storage: Storage) => Promise<E[]>;
    append: (storage: Storage, events: [E, ...E[]], writtenAt: Date) => Promise<unknown>;
  };
  inPostgres: {
    isEmpty: (sql: postgres.Sql) => Promise<boolean>;
    /** Bring the rows up to date with events they may not include yet. */
    show: (tx: postgres.TransactionSql, events: E[]) => Promise<void>;
    /** Make the rows hold exactly what these events add up to. */
    replace: (tx: postgres.TransactionSql, events: E[]) => Promise<void>;
    /** The events that would have led to the rows there are. */
    asEvents: (sql: postgres.Sql) => Promise<E[]>;
  };
  /** What an event is about: two about the same thing undo one another. */
  aboutOf: (event: E) => string;
};

/** A change was refused because storage may hold older ones that are not shown yet. */
export class NotReadyError extends Error {}

const FLUSH_INTERVAL_MS = 60_000;

export function createJournal<E extends EventStamp & { kind: string }>(
  kind: JournalKind<E>,
  deps: JournalDeps,
) {
  const { sql, storage, log } = deps;
  const { inStorage, inPostgres, things } = kind;
  const now = deps.now ?? (() => new Date());
  const flushIntervalMs = deps.flushIntervalMs ?? FLUSH_INTERVAL_MS;
  // Named after the storage, so that a daemon started on another one from the
  // same directory neither takes these events there nor drops them.
  const { spoolDir, spooled = true } = deps;
  const spoolName = `${kind.name}-${sha256(storage.describe()).slice(0, 12)}.jsonl`;
  const spool = spooled
    ? createSpool(join(spoolDir, spoolName), kind.line)
    : createWriteThrough<E>(storage.describe(), (events) =>
        inStorage.append(storage, events, now()),
      );

  /**
   * Two queues. `local` holds what touches the spool or the tables, and never
   * waits for storage: a click must not. `remote` holds what reads or writes
   * the events in storage, and queues its own local parts. So while something
   * in `remote` runs, no event leaves the spool but by its hand.
   *
   * Without a spool `local` does wait for storage, and with it the next click.
   */
  const local = createQueue();
  const remote = createQueue();

  let loaded = false;
  /** False while an event in the spool may be missing from the tables. */
  let shown = false;
  /** Without a spool: what is in storage although its commit failed. */
  let unshown: E[] = [];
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
    const events = [...spool.pending(), ...unshown];
    if (events.length > 0) await sql.begin((tx) => inPostgres.show(tx, events));
    unshown = [];
    shown = true;
  };

  /**
   * An empty table may be a new one that storage has events for. Nothing is
   * written to it before settle() has filled it: with a single row in it,
   * nobody could tell any more that the rest is missing.
   */
  const mayLackEverything = async (): Promise<boolean> =>
    !opened && (await inPostgres.isEmpty(sql));

  /**
   * Events left for a storage that is gone would wait for ever: one whose
   * directory was moved, say. Which storage they belong to now is for a person
   * to know, so they are only pointed out.
   */
  const reportOtherSpools = async (): Promise<void> => {
    const other = new RegExp(`^${kind.name}-[0-9a-f]{12}\\.jsonl$`);
    // Without a spool there is usually no directory either. What cannot be read
    // is no reason not to start then, but there may be something in it.
    const unlessSpooled = (path: string) => (error: NodeJS.ErrnoException) => {
      if (spooled) throw error;
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        log(`cannot tell whether ${path} holds ${things} from before: ${error.message}`);
      }
      return null;
    };
    const names = (await readdir(spoolDir).catch(unlessSpooled(spoolDir))) ?? [];
    for (const name of names) {
      if ((spooled && name === spoolName) || !other.test(name)) continue;
      const path = join(spoolDir, name);
      const file = await stat(path).catch(unlessSpooled(path));
      if (!file || file.size === 0) continue;
      if (name === spoolName) {
        log(
          `${path} holds ${things} that are not in ${storage.describe()} yet, and SPOOL_ENABLED is false; ` +
            "start the daemon once with SPOOL_ENABLED=true to write them",
        );
        continue;
      }
      log(
        `${path} holds ${things} that were made with another TSUZURI_STORAGE and are not in it yet; ` +
          `if it is this one under a new name, stop the daemon, append the file to ${spoolName}, delete it, start the daemon${spooled ? "" : " once with SPOOL_ENABLED=true"} and run tsuzuri rebuild`,
      );
    }
  };

  /** In `remote`. Write the tables anew from every event there is. */
  const project = async (): Promise<number> => {
    // Read before `local`, so that no click waits for it: what is changed in
    // the meantime is still in the spool. Without a spool it would be in neither.
    const before = spooled ? await inStorage.read(storage) : null;
    return local(async () => {
      const events = before ?? (await inStorage.read(storage));
      const all = [...events, ...spool.pending()];
      const recorded = new Set(all.map(kind.aboutOf));
      const lost = (await inPostgres.asEvents(sql)).filter(
        (event) => !recorded.has(kind.aboutOf(event)),
      );
      await sql.begin((tx) => inPostgres.replace(tx, all));
      // Nobody asked for this, so it is not left unsaid.
      if (lost.length > 0) {
        log(`dropped ${lost.length} ${things}: in PostgreSQL but not in storage`);
      }
      return recorded.size;
    });
  };

  /**
   * In `remote`. Settle, once, whether storage or PostgreSQL has something the
   * other lacks. Comes before the first flush: after it, storage holding events
   * would no longer mean that the older ones are among them.
   */
  const settle = async (): Promise<void> => {
    await local(readySpool);
    if (opened) return;
    const recorded = await inStorage.any(storage);
    if (await inPostgres.isEmpty(sql)) {
      if (recorded || spool.pending().length > 0) {
        log(`nothing in PostgreSQL yet: restored ${await project()} ${things} from storage`);
      }
    } else if (!recorded) {
      // The first start with events: what was made before them is only here.
      const before = await inPostgres.asEvents(sql);
      // Those made since are in the spool and go with the flush.
      const spooled = new Set(spool.pending().map(actionOf));
      const [first, ...rest] = before.filter((event) => !spooled.has(actionOf(event)));
      if (first) {
        await inStorage.append(storage, [first, ...rest], now());
        log(`recorded ${rest.length + 1} existing ${things} in storage`);
      }
    }
    opened = true;
  };

  /** What an event says, whichever id it was given. */
  const actionOf = (event: E): string =>
    `${kind.aboutOf(event)} ${event.kind} ${event.at.getTime()}`;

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
      // In `local`, where no change is half way. One whose commit fails after
      // its events were taken here would leave the spool without ever being
      // shown.
      const [first, ...rest] = await local(async () => {
        await readySpool();
        return spool.pending();
      });
      if (!first) return;
      // A write that failed may still have arrived, and then the same events
      // are written twice. They keep their ids and times, so they add up to
      // the same.
      await inStorage.append(storage, [first, ...rest], now());
      written = rest.length + 1;
      await dropWritten();
      // Those made while it was being written.
      schedule();
    });

  const open = async (): Promise<void> => {
    if (!opened) await remote(settle);
  };

  return {
    /**
     * Take up the spool. Throws when it cannot be used, which would otherwise
     * show only once somebody changes something.
     */
    start: (): Promise<void> => local(readySpool),

    /** Make sure the tables are not missing what storage has, or the reverse. */
    open,

    /**
     * Make one change: `work` writes its rows and answers with its events. All
     * of it or nothing, and one change at a time.
     *
     * `stampAfter` is the time for its events, given the last one about the
     * same things: the last event decides, so a clock that stepped back must
     * not put a change before what it changes.
     */
    record: async <T>(
      work: (
        tx: postgres.TransactionSql,
        stampAfter: (last: Iterable<Date>) => Date,
      ) => Promise<{ events: E[]; result: T }>,
    ): Promise<T> => {
      // The one case in which a change waits for storage. Without a spool every
      // one does, and the first must not get there before what is from before
      // there were events: see settle().
      if (!spooled || (await mayLackEverything())) {
        await open().catch((error: unknown) => {
          throw new NotReadyError(
            `nothing can be changed before earlier ${things} were looked for in ${storage.describe()}: ${describe(error)}`,
            { cause: error },
          );
        });
      }
      return local(async () => {
        await readySpool();
        let done: { events: E[]; result: T } | null = null;
        try {
          await sql.begin(async (tx) => {
            done = await work(tx, (last) => {
              let latest = now().getTime();
              for (const at of last) latest = Math.max(latest, at.getTime() + 1);
              return new Date(latest);
            });
            // Last, so that an event is recorded only for a change PostgreSQL
            // takes, and shown only once it is recorded.
            if (done.events.length === 0) return;
            await spool.append(done.events);
            if (!spooled) unshown = done.events;
          });
          unshown = [];
        } catch (error) {
          // It may be recorded all the same, when the commit is what failed.
          // The next change or flush then shows it.
          shown = false;
          schedule();
          throw error;
        }
        schedule();
        return (done as unknown as { result: T }).result;
      });
    },

    /** Write what is waiting to storage. */
    flush,

    /** Write the tables anew from storage and what is waiting to go there. */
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
