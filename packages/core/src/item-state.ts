import { compareEvents, type EventStamp } from "./event.ts";

/** Everything a person can record about an item. Each pair is one mark, set and taken back. */
export const ITEM_STATE_KINDS = ["read", "unread", "star", "unstar", "skip", "unskip"] as const;
export type ItemStateKind = (typeof ITEM_STATE_KINDS)[number];

/** One recorded action on one item. */
export type ItemStateEvent = EventStamp & {
  kind: ItemStateKind;
  userId: string;
  itemId: string;
  /**
   * On a `read`: nobody opened the article. Its picture was on the screen, in a
   * list that is looked through and not read.
   */
  glanced?: boolean;
};

/** What a person's actions on an item add up to. A mark holds when it was set. */
export type ItemState = {
  userId: string;
  itemId: string;
  readAt: Date | null;
  /** It is read only by a glance. False when it is not read. */
  glanced: boolean;
  starredAt: Date | null;
  skippedAt: Date | null;
  /** The `at` of the last event about the item, whichever mark it was about. */
  updatedAt: Date;
};

const EFFECTS = {
  read: { mark: "readAt", set: true },
  unread: { mark: "readAt", set: false },
  star: { mark: "starredAt", set: true },
  unstar: { mark: "starredAt", set: false },
  skip: { mark: "skippedAt", set: true },
  unskip: { mark: "skippedAt", set: false },
} as const satisfies Record<ItemStateKind, { mark: keyof ItemState; set: boolean }>;

/**
 * The state of every item the events are about, whatever order they are given
 * in. Each mark follows the last event about that mark, so a star says nothing
 * about whether the item is read.
 *
 * `known` is state that earlier events already added up to: an event no later
 * than it is part of it and is passed over. An item whose marks were all taken
 * back stays in the result, because its `updatedAt` is what a later event has
 * to come after.
 */
export function foldItemStates(
  events: Iterable<ItemStateEvent>,
  known: Iterable<ItemState> = [],
): ItemState[] {
  const before = new Map<string, ItemState>();
  for (const state of known) before.set(keyOf(state), state);

  const states = new Map<string, ItemState>();
  for (const event of [...events].sort(compareEvents)) {
    const key = keyOf(event);
    const base = before.get(key);
    if (base && event.at <= base.updatedAt) continue;
    const state = states.get(key) ??
      base ?? {
        userId: event.userId,
        itemId: event.itemId,
        readAt: null,
        glanced: false,
        starredAt: null,
        skippedAt: null,
        updatedAt: event.at,
      };
    const { mark, set } = EFFECTS[event.kind];
    states.set(key, {
      ...state,
      [mark]: set ? event.at : null,
      ...(mark === "readAt" ? { glanced: set && event.glanced === true } : {}),
      updatedAt: event.at,
    });
  }
  return [...states.values()];
}

function keyOf({ userId, itemId }: { userId: string; itemId: string }): string {
  return `${userId} ${itemId}`;
}
