import { describe, expect, test } from "bun:test";

import {
  foldItemStates,
  type ItemState,
  type ItemStateEvent,
  type ItemStateKind,
} from "./item-state.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute));
let nextId = 0;
const event = (
  minute: number,
  kind: ItemStateKind,
  extra: Partial<ItemStateEvent> = {},
): ItemStateEvent => ({
  eventId: `e${String(nextId++).padStart(4, "0")}`,
  at: at(minute),
  kind,
  userId: "u1",
  itemId: "i1",
  ...extra,
});
const state = (extra: Partial<ItemState> = {}): ItemState => ({
  userId: "u1",
  itemId: "i1",
  readAt: null,
  glanced: false,
  starredAt: null,
  skippedAt: null,
  updatedAt: at(0),
  ...extra,
});

describe("foldItemStates", () => {
  test("each mark holds when it was last set, and one says nothing about another", () => {
    expect(foldItemStates([event(1, "read"), event(2, "star"), event(3, "skip")])).toEqual([
      state({ readAt: at(1), starredAt: at(2), skippedAt: at(3), updatedAt: at(3) }),
    ]);
  });

  for (const [set, unset, mark] of [
    ["read", "unread", "readAt"],
    ["star", "unstar", "starredAt"],
    ["skip", "unskip", "skippedAt"],
  ] as const) {
    test(`${unset} takes ${set} back, and ${set} again is the new time`, () => {
      expect(foldItemStates([event(1, set), event(2, unset)])).toEqual([
        state({ updatedAt: at(2) }),
      ]);
      expect(foldItemStates([event(1, set), event(2, unset), event(3, set)])).toEqual([
        state({ [mark]: at(3), updatedAt: at(3) }),
      ]);
    });
  }

  test("the order they are given in does not matter, nor does getting one twice", () => {
    const events = [event(1, "read"), event(2, "star"), event(3, "unread"), event(4, "unstar")];
    const folded = foldItemStates(events);
    expect(foldItemStates(events.toReversed())).toEqual(folded);
    expect(foldItemStates([...events, ...events])).toEqual(folded);
  });

  test("of two at the same instant the larger event id is the last", () => {
    const read = event(1, "read", { eventId: "a" });
    const unread = event(1, "unread", { eventId: "b" });
    expect(foldItemStates([unread, read])).toMatchObject([{ readAt: null }]);
    expect(foldItemStates([{ ...unread, eventId: "0" }, read])).toMatchObject([{ readAt: at(1) }]);
  });

  test("a glance is a read that opening the article makes a full one", () => {
    const glance = event(1, "read", { glanced: true });
    expect(foldItemStates([glance, event(2, "star")])).toEqual([
      state({ readAt: at(1), glanced: true, starredAt: at(2), updatedAt: at(2) }),
    ]);
    expect(foldItemStates([glance, event(2, "read")])).toEqual([
      state({ readAt: at(2), updatedAt: at(2) }),
    ]);
    expect(foldItemStates([glance, event(2, "unread")])).toEqual([state({ updatedAt: at(2) })]);
  });

  test("items and users are kept apart", () => {
    const folded = foldItemStates([
      event(1, "read"),
      event(2, "read", { itemId: "i2" }),
      event(3, "unread", { userId: "u2" }),
    ]);
    expect(folded.map((s) => [s.userId, s.itemId, s.readAt])).toEqual([
      ["u1", "i1", at(1)],
      ["u1", "i2", at(2)],
      ["u2", "i1", null],
    ]);
  });

  describe("on top of what is known", () => {
    const known = state({ readAt: at(1), starredAt: at(5), updatedAt: at(5) });

    test("a later event changes its own mark only", () => {
      expect(foldItemStates([event(6, "unread")], [known])).toEqual([
        state({ starredAt: at(5), updatedAt: at(6) }),
      ]);
    });

    test("events it already includes change nothing", () => {
      expect(foldItemStates([event(4, "unread"), event(5, "unstar")], [known])).toEqual([]);
    });

    test("several made at one instant all count", () => {
      expect(foldItemStates([event(6, "unread"), event(6, "skip")], [known])).toEqual([
        state({ starredAt: at(5), skippedAt: at(6), updatedAt: at(6) }),
      ]);
    });

    test("only items the events are about come back", () => {
      expect(foldItemStates([event(6, "read", { itemId: "i2" })], [known])).toMatchObject([
        { itemId: "i2" },
      ]);
    });
  });
});
