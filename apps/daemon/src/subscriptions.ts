import { isDeepStrictEqual } from "node:util";
import { checkSourceConfig, RuleError } from "@tsuzuri/collector";
import {
  changeLabels,
  foldSubscriptions,
  type LabelChange,
  latestSubscriptionEvents,
  normalizeLabels,
  type SourceKind,
  type Subscription,
  type SubscriptionEvent,
} from "@tsuzuri/core";
import {
  DEFAULT_USER_ID,
  type DroppedSource,
  projectSubscriptions,
  type SourceRow,
} from "@tsuzuri/db";
import { appendSubscriptionEvents, readSubscriptionEvents, type Storage } from "@tsuzuri/store";
import type postgres from "postgres";

import { whenFree } from "./lock.ts";

/**
 * The subscription list: the one place in the daemon that changes it.
 *
 * The events in storage are the record. This keeps the list they add up to in
 * memory, decides every change against that list rather than against
 * PostgreSQL, and writes `sources` as a projection of it. Safe because one
 * daemon is the only writer of events in a storage, which is also why the
 * list, once read, does not have to be read again. A round (round.ts) beside
 * it reads the list and writes `sources` too, one at a time with this.
 */

export type SubscriptionsDeps = {
  sql: postgres.Sql;
  storage: Storage;
  log: (message: string) => void;
  now?: () => Date;
};

export type NewSubscription = {
  url: string;
  kind: SourceKind;
  config: Record<string, unknown>;
  title: string | null;
  siteUrl: string | null;
  fetchIntervalSeconds: number;
  labels: string[];
};

export type SubscriptionChange = {
  disabled?: boolean | undefined;
  labels?: LabelChange | undefined;
  /** Replaces the whole configuration. */
  config?: Record<string, unknown> | undefined;
};

/** The change does not fit the subscription it is about. */
export class SubscriptionChangeError extends Error {}

export type ImportResult = {
  imported: Subscription[];
  /** Already subscribed to, the relabelled ones included. */
  skipped: number;
  /** Already subscribed to, and gained a label from the import. */
  relabelled: number;
};

/** Storage could not be read or did not take a change, whatever the change was. */
export class SubscriptionStorageError extends Error {}

export type Subscriptions = ReturnType<typeof createSubscriptions>;

/** What the events read so far add up to. */
type Ledger = {
  latest: Map<string, SubscriptionEvent>;
  live: Subscription[];
  /** The `at` of the newest event, in ms; 0 when there is none. */
  lastAt: number;
};

/** An event before it has been given its id and time. */
type Change =
  | { kind: "subscribe" | "update_subscription"; subscription: Subscription }
  | { kind: "unsubscribe"; subscription: Subscription };

function ledgerOf(events: Iterable<SubscriptionEvent>): Ledger {
  const latest = latestSubscriptionEvents(events);
  let lastAt = 0;
  for (const event of latest.values()) lastAt = Math.max(lastAt, event.at.getTime());
  return { latest, live: foldSubscriptions(latest.values()), lastAt };
}

export function createSubscriptions(deps: SubscriptionsDeps) {
  const { sql, storage, log } = deps;
  const now = deps.now ?? (() => new Date());

  // Changes run one at a time: each is decided against the list the one before
  // it left behind, and a projection never overwrites a newer one.
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const result = chain.then(work);
    chain = result.catch(() => undefined);
    return result;
  };

  /** The newest `at` given out, also to events that storage may not have. */
  let lastIssuedAt = 0;

  /**
   * Give changes made together one instant, later than every recorded event.
   *
   * What a subscription is now is decided by the last event about it, so a
   * clock that stepped back must not put today's change before yesterday's.
   */
  const toEvents = (changes: Change[], ledger: Ledger): SubscriptionEvent[] => {
    const at = new Date(Math.max(now().getTime(), ledger.lastAt + 1, lastIssuedAt + 1));
    lastIssuedAt = at.getTime();
    return changes.map((change): SubscriptionEvent => {
      const common = { eventId: crypto.randomUUID(), at };
      if (change.kind === "unsubscribe") {
        const { id, userId } = change.subscription;
        return { ...common, kind: "unsubscribe", subscriptionId: id, userId };
      }
      return { ...common, kind: change.kind, subscription: change.subscription };
    });
  };

  const append = async (events: [SubscriptionEvent, ...SubscriptionEvent[]]): Promise<void> => {
    try {
      await appendSubscriptionEvents(storage, events);
    } catch (error) {
      throw new SubscriptionStorageError(
        `the change could not be recorded in ${storage.describe()}: ${describe(error)}`,
        { cause: error },
      );
    }
  };

  let opened: Promise<Ledger> | null = null;

  /**
   * The list as storage has it, read once and brought into `sources`.
   *
   * Everything here starts with this, so nothing fetches, loads or changes a
   * subscription before the list is known. A read that failed is tried again
   * by the next caller.
   */
  const open = (): Promise<Ledger> => {
    opened ??= whenFree(sql, "subscriptions", read).catch((error: unknown) => {
      opened = null;
      throw error;
    });
    return opened;
  };

  const read = async (): Promise<Ledger> => {
    let ledger = ledgerOf(
      await readSubscriptionEvents(storage).catch((error: unknown) => {
        throw new SubscriptionStorageError(
          `subscriptions could not be read from ${storage.describe()}: ${describe(error)}`,
          { cause: error },
        );
      }),
    );

    // The first start with events: subscriptions made before them exist only
    // in PostgreSQL. They keep their ids, which items in storage refer to.
    if (ledger.latest.size === 0) {
      const rows = await existingSources();
      const [first, ...rest] = toEvents(
        rows.map((subscription) => ({ kind: "subscribe", subscription })),
        ledger,
      );
      if (first) {
        await append([first, ...rest]);
        ledger = ledgerOf([first, ...rest]);
        log(`recorded ${rows.length} existing subscriptions in storage`);
      }
    }

    const { latest, live } = ledger;
    const dropped = await project(live);
    for (const { id, url } of dropped) {
      // Nobody asked for either of these, so they are not left unsaid.
      const last = latest.get(id);
      if (last === undefined) log(`dropped ${url}: it was in PostgreSQL but not in storage`);
      else if (last.kind !== "unsubscribe") log(`dropped ${url}: a newer subscription has its URL`);
    }
    return ledger;
  };

  const existingSources = async (): Promise<Subscription[]> => {
    const rows = await sql<
      (Pick<
        SourceRow,
        "id" | "userId" | "kind" | "url" | "title" | "siteUrl" | "status" | "labels" | "createdAt"
      > & { config: string; fetchIntervalSeconds: number })[]
    >`
      SELECT id, user_id AS "userId", kind, url, title, site_url AS "siteUrl",
             config::text AS config, status, labels,
             fetch_interval_seconds AS "fetchIntervalSeconds", created_at AS "createdAt"
      FROM sources
      ORDER BY created_at, id
    `;
    return rows.map(({ status, config, ...row }) => ({
      ...row,
      config: JSON.parse(config) as Record<string, unknown>,
      labels: normalizeLabels(row.labels),
      disabled: status === "disabled",
      createdAt: new Date(row.createdAt),
    }));
  };

  const project = (live: Subscription[]): Promise<DroppedSource[]> =>
    sql.begin((tx) => projectSubscriptions(tx, live));

  /**
   * Whether PostgreSQL would take the list, without changing anything: a value
   * it refuses must not end up in an event that no projection could ever apply.
   */
  const rehearse = async (live: Subscription[]): Promise<void> => {
    const undo = new Error("rehearsed");
    try {
      await sql.begin(async (tx) => {
        await projectSubscriptions(tx, live);
        throw undo;
      });
    } catch (error) {
      if (error !== undo) throw error;
    }
  };

  /**
   * Subscriptions a write that was reported as failed was about. It may still
   * arrive, at any time, and must not then be the last word on them.
   */
  const doubtful = new Map<string, Subscription>();

  /** What the doubtful subscriptions are now, for all that is not changing anyway. */
  const settled = (ledger: Ledger, changes: Change[]): Change[] => {
    const changing = new Set(changes.map((change) => change.subscription.id));
    return [...doubtful.values()]
      .filter(({ id }) => !changing.has(id))
      .map((subscription): Change => {
        const last = ledger.latest.get(subscription.id);
        return last === undefined || last.kind === "unsubscribe"
          ? { kind: "unsubscribe", subscription }
          : { kind: "update_subscription", subscription: last.subscription };
      });
  };

  /**
   * Record changes, then show them.
   *
   * Storage first, so a client is never shown a change that a rebuild would
   * undo. While it is written only the lock is held in PostgreSQL, with one
   * connection and no row, so a slow storage does not hold up loads.
   *
   * Called with no changes as well: an answer that things are so already is
   * only true if a write still on its way cannot make them different.
   */
  const commit = async (ledger: Ledger, wanted: Change[]): Promise<void> => {
    const changes = [...wanted, ...settled(ledger, wanted)];
    const [first, ...rest] = toEvents(changes, ledger);
    if (!first) return;
    const next = ledgerOf([...ledger.latest.values(), first, ...rest]);
    await rehearse(next.live);
    try {
      await whenFree(sql, "subscriptions", async () => {
        try {
          await append([first, ...rest]);
        } catch (error) {
          for (const { subscription } of changes) doubtful.set(subscription.id, subscription);
          throw error;
        }
        doubtful.clear();
        await project(next.live);
      });
      opened = Promise.resolve(next);
    } catch (error) {
      // A write that failed may still have arrived (a timeout), and one that
      // arrived counts even when it could not be shown. Which it was is for
      // storage to say, so the next caller reads the list again.
      opened = null;
      throw error;
    }
  };

  const find = (ledger: Ledger, url: string): Subscription | undefined =>
    ledger.live.find((s) => s.userId === DEFAULT_USER_ID && s.url === url);

  const create = (draft: NewSubscription): Subscription => ({
    id: crypto.randomUUID(),
    userId: DEFAULT_USER_ID,
    disabled: false,
    createdAt: now(),
    ...draft,
    config: checkConfig(draft.kind, draft.config),
    labels: normalizeLabels(draft.labels),
  });

  return {
    /** Every subscription, disabled ones included, oldest first. */
    list: async (): Promise<Subscription[]> => (await open()).live,

    /**
     * The new subscription, or null when the URL is already subscribed to.
     * Configurations are checked here and in `update` rather than by the caller,
     * because what one may say depends on the kind of the subscription.
     */
    subscribe: (draft: NewSubscription): Promise<Subscription | null> =>
      enqueue(async () => {
        const ledger = await open();
        if (find(ledger, draft.url)) {
          await commit(ledger, []);
          return null;
        }
        const subscription = create(draft);
        await commit(ledger, [{ kind: "subscribe", subscription }]);
        return subscription;
      }),

    /** False when there is no such subscription. */
    update: (id: string, change: SubscriptionChange): Promise<boolean> =>
      enqueue(async () => {
        const ledger = await open();
        const current = ledger.live.find((subscription) => subscription.id === id);
        if (!current) {
          await commit(ledger, []);
          return false;
        }
        const subscription: Subscription = {
          ...current,
          config: change.config ? checkConfig(current.kind, change.config) : current.config,
          disabled: change.disabled ?? current.disabled,
          labels: changeLabels(current.labels, change.labels ?? {}),
        };
        // Asking for what is already so is not a change to record.
        const same =
          subscription.disabled === current.disabled &&
          isDeepStrictEqual(subscription.config, current.config) &&
          sameLabels(subscription.labels, current.labels);
        await commit(ledger, same ? [] : [{ kind: "update_subscription", subscription }]);
        return true;
      }),

    /** False when there is no such subscription. */
    unsubscribe: (id: string): Promise<boolean> =>
      enqueue(async () => {
        const ledger = await open();
        const subscription = ledger.live.find((candidate) => candidate.id === id);
        if (!subscription) {
          await commit(ledger, []);
          return false;
        }
        // The same feed can be recorded twice; see foldSubscriptions. Only one
        // of them shows, and leaving it must not bring out the other.
        const changes: Change[] = [];
        for (const event of ledger.latest.values()) {
          if (event.kind === "unsubscribe") continue;
          const { userId, url } = event.subscription;
          if (userId === subscription.userId && url === subscription.url) {
            changes.push({ kind: "unsubscribe", subscription: event.subscription });
          }
        }
        await commit(ledger, changes);
        return true;
      }),

    /**
     * Subscribe to every feed not subscribed to yet, as one recorded batch.
     *
     * One that is already there only gains the labels it lacks. Its title and
     * everything else stay, and no label is taken away: a file exported last
     * year says nothing about what was decided since.
     */
    importFeeds: (drafts: NewSubscription[]): Promise<ImportResult> =>
      enqueue(async () => {
        const ledger = await open();
        const changes: Change[] = [];
        const imported: Subscription[] = [];
        let skipped = 0;
        for (const draft of drafts) {
          const current = find(ledger, draft.url);
          if (!current) {
            const subscription = create(draft);
            imported.push(subscription);
            changes.push({ kind: "subscribe", subscription });
            continue;
          }
          skipped += 1;
          const labels = changeLabels(current.labels, { add: draft.labels });
          if (!sameLabels(labels, current.labels)) {
            changes.push({
              kind: "update_subscription",
              subscription: { ...current, labels },
            });
          }
        }
        await commit(ledger, changes);
        return { imported, skipped, relabelled: changes.length - imported.length };
      }),

    /** Read the list from storage again and make `sources` match it. */
    rebuild: (): Promise<void> =>
      enqueue(async () => {
        // One read at a time. An older one still on its way would otherwise
        // project after this one, and show a list without what came since.
        while (opened) {
          const current: Promise<Ledger> = opened;
          await current.catch(() => undefined);
          if (opened === current) opened = null;
        }
        await open();
      }),
  };
}

function checkConfig(kind: SourceKind, config: Record<string, unknown>): Record<string, unknown> {
  try {
    return checkSourceConfig(kind, config);
  } catch (error) {
    if (error instanceof RuleError) throw new SubscriptionChangeError(error.message);
    throw error;
  }
}

function sameLabels(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((label, index) => label === b[index]);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
