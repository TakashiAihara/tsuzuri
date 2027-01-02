import {
  foldItemStates,
  ITEM_STATE_KINDS,
  type ItemState,
  type ItemStateEvent,
  type ItemStateKind,
} from "@tsuzuri/core";
import {
  DEFAULT_USER_ID,
  itemStateIsEmpty,
  readItemStates,
  replaceItemStates,
  writeItemStates,
} from "@tsuzuri/db";
import { appendItemStateEvents, hasItemStateEvents, readItemStateEvents } from "@tsuzuri/store";
import { z } from "zod";

import { createJournal, type JournalDeps, type JournalKind } from "./journal.ts";

/**
 * What a person marked: read, starred, skipped. The one place in the daemon
 * that changes item_state. How it is recorded is the journal's.
 */

export const itemStateLine: z.ZodType<ItemStateEvent> = z.object({
  eventId: z.string().min(1),
  at: z.iso.datetime().transform((value) => new Date(value)),
  kind: z.enum(ITEM_STATE_KINDS),
  userId: z.guid(),
  itemId: z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex characters"),
  glanced: z.boolean().optional(),
});

const ITEM_STATE: JournalKind<ItemStateEvent> = {
  name: "item-state",
  things: "reads, stars and skips",
  line: itemStateLine,
  inStorage: {
    any: hasItemStateEvents,
    read: readItemStateEvents,
    append: appendItemStateEvents,
  },
  inPostgres: {
    isEmpty: itemStateIsEmpty,
    show: async (tx, events) => {
      const known = await readItemStates(tx, [...new Set(events.map((event) => event.itemId))]);
      await writeItemStates(tx, foldItemStates(events, known));
    },
    replace: (tx, events) => replaceItemStates(tx, foldItemStates(events)),
    asEvents: async (sql) => (await readItemStates(sql)).flatMap(asEvents),
  },
  /** The mark an event sets or takes back. */
  aboutOf: ({ userId, itemId, kind }) => `${userId} ${itemId} ${kind.replace(/^un/, "")}`,
};

/** What to change. A mark that is left out stays as it is. */
export type ItemStateChange = {
  read?: boolean | undefined;
  starred?: boolean | undefined;
  skipped?: boolean | undefined;
};

export type ItemStates = ReturnType<typeof createItemStates>;

export function createItemStates(deps: JournalDeps) {
  const journal = createJournal(ITEM_STATE, deps);

  /**
   * Decide on marks from what is known about these items, record one event for
   * each and show them. All of them or none.
   */
  const record = (itemIds: string[], decide: (known: ItemState[]) => Mark[]): Promise<Mark[]> =>
    journal.record(async (tx, stampAfter) => {
      const known = (await readItemStates(tx, itemIds)).filter(
        (state) => state.userId === DEFAULT_USER_ID,
      );
      const marks = decide(known);
      if (marks.length === 0) return { events: [], result: marks };
      const at = stampAfter(known.map((state) => state.updatedAt));
      const events = marks.map(
        ({ itemId, ...mark }): ItemStateEvent => ({
          eventId: crypto.randomUUID(),
          at,
          ...mark,
          userId: DEFAULT_USER_ID,
          itemId,
        }),
      );
      await writeItemStates(tx, foldItemStates(events, known));
      return { events, result: marks };
    });

  const { start, open, flush, rebuild, stop } = journal;
  return {
    start,
    open,
    flush,
    rebuild,
    stop,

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
          // One that was only glanced at is read with the story now.
          const read = readIds(known.filter((state) => !state.glanced));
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
     * the answer unread takes back this change and none before it. So a glance
     * at an article that was opened before changes nothing about it.
     */
    markRead: async (
      itemIds: string[],
      read: boolean,
      { glanced = false }: { glanced?: boolean } = {},
    ): Promise<string[]> => {
      const marks = await record(itemIds, (known) => {
        const already = readIds(known);
        return [...new Set(itemIds)]
          .filter((id) => already.has(id) !== read)
          .map((itemId) => ({
            itemId,
            kind: read ? "read" : "unread",
            ...(read && glanced ? { glanced } : {}),
          }));
      });
      return marks.map((mark) => mark.itemId);
    },
  };
}

/** What one event says about one item. */
type Mark = Pick<ItemStateEvent, "itemId" | "kind" | "glanced">;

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
  return marks.flatMap(([kind, at]) => {
    if (!at) return [];
    const glanced = kind === "read" && state.glanced ? { glanced: true } : {};
    return [{ eventId: crypto.randomUUID(), at, kind, userId, itemId, ...glanced }];
  });
}
