import { describe, expect, test } from "bun:test";

import {
  foldTagging,
  isTagged,
  normalizeTagName,
  type Tag,
  type TagChange,
  type TagEvent,
  type Tagging,
  tagKey,
  undoneDecision,
  undoneTag,
} from "./tag.ts";

const USER = "00000000-0000-0000-0000-000000000001";
const tag = (name: string, byModel = false): Tag => ({ name, byModel, createdAt: new Date(0) });

/** Events one after the other: each change list is one operation, a millisecond after the last. */
function record(...operations: TagChange[][]): TagEvent[] {
  return operations.flatMap((changes, index) =>
    changes.map(
      (change, nth) =>
        ({
          eventId: `e${index}-${nth}`,
          at: new Date(1000 + index),
          op: `op${index}`,
          userId: USER,
          ...change,
        }) as TagEvent,
    ),
  );
}

const summary = ({ tags, decisions }: Tagging) => ({
  tags: Object.fromEntries(
    tags.map(({ tagId, value }) => [
      tagId,
      value.deleted ? `gone:${value.deleted.mergedInto}` : value.tag.name,
    ]),
  ),
  decisions: Object.fromEntries(
    decisions.map(({ tagId, itemId, value }) => [`${itemId} ${tagId}`, value]),
  ),
});

describe("foldTagging", () => {
  const events = record(
    [
      { kind: "create_tag", tagId: "t", tag: tag("LLM") },
      { kind: "tag", tagId: "t", itemId: "a" },
      { kind: "tag", tagId: "t", itemId: "b" },
    ],
    [{ kind: "untag", tagId: "t", itemId: "b" }],
    [{ kind: "update_tag", tagId: "t", tag: tag("生成 AI") }],
  );

  test("the last event decides, and what was before it is kept", () => {
    const folded = foldTagging(events);
    expect(summary(folded)).toEqual({
      tags: { t: "生成 AI" },
      decisions: { "a t": "on", "b t": "off" },
    });
    expect(folded.tags[0]?.before).toEqual({ tag: tag("LLM"), deleted: null });
    expect(folded.decisions.find((state) => state.itemId === "b")).toMatchObject({
      before: "on",
      op: "op1",
    });
  });

  test("neither the order nor a repeated event makes a difference", () => {
    const shuffled = [...events.toReversed(), ...events];
    const sorted = (of: Tagging) => ({
      tags: of.tags.toSorted((a, b) => (a.tagId < b.tagId ? -1 : 1)),
      decisions: of.decisions.toSorted((a, b) => (a.itemId < b.itemId ? -1 : 1)),
    });
    expect(sorted(foldTagging(shuffled))).toEqual(sorted(foldTagging(events)));
  });

  test("goes on from what is known, and passes over what is part of it", () => {
    const known = foldTagging(events.slice(0, 3));
    const later = foldTagging(events, known);
    expect(summary(later)).toEqual({ tags: { t: "生成 AI" }, decisions: { "b t": "off" } });
    expect(later.decisions[0]?.before).toBe("on");
    expect(foldTagging(events, foldTagging(events))).toEqual({
      tags: [],
      decisions: [],
      rejections: [],
    });
  });

  test("a deleted tag keeps its name and its articles, and comes back with them", () => {
    const gone = record(
      [
        { kind: "create_tag", tagId: "t", tag: tag("LLM") },
        { kind: "tag", tagId: "t", itemId: "a" },
      ],
      [{ kind: "delete_tag", tagId: "t", mergedInto: "u" }],
    );
    const folded = foldTagging(gone);
    expect(folded.tags[0]?.value).toEqual({ tag: tag("LLM"), deleted: { mergedInto: "u" } });
    expect(folded.decisions[0]?.value).toBe("on");
    const [state] = folded.tags;
    expect(undoneTag(state as (typeof folded.tags)[0])).toEqual({
      kind: "create_tag",
      tagId: "t",
      tag: tag("LLM"),
    });
  });

  test("a word is rejected once, by the last event that says so", () => {
    const rejected = record(
      [{ kind: "reject_tag", word: "crypto" }],
      [{ kind: "reject_tag", word: "crypto" }],
      [{ kind: "reject_tag", word: "web3" }],
    );
    const [crypto, web3] = [
      { userId: USER, word: "crypto", op: "op1", at: new Date(1001) },
      { userId: USER, word: "web3", op: "op2", at: new Date(1002) },
    ];
    expect(foldTagging(rejected)).toEqual({ tags: [], decisions: [], rejections: [crypto, web3] });
    const known = { tags: [], decisions: [], rejections: [crypto] };
    expect(foldTagging(rejected, known).rejections).toEqual([web3]);
  });

  test("a deletion without a beginning is nothing", () => {
    expect(
      foldTagging(record([{ kind: "delete_tag", tagId: "t", mergedInto: null }])).tags,
    ).toEqual([]);
  });
});

test("the person's decision goes before the model's", () => {
  expect(isTagged("on", false)).toBe(true);
  expect(isTagged("off", true)).toBe(false);
  expect(isTagged(null, true)).toBe(true);
  expect(isTagged(null, false)).toBe(false);
});

describe("names", () => {
  test("case, width, spaces and hyphens do not make another tag", () => {
    for (const name of [
      "Query Planners",
      " query  planners ",
      "query-planners",
      "ＱＵＥＲＹ　planners",
    ]) {
      expect(tagKey(name)).toBe("query-planners");
    }
    expect(tagKey("生成 AI")).toBe("生成-ai");
    expect(tagKey(" - ")).toBeNull();
  });

  test("the name is shown as it was typed, but for its spaces", () => {
    expect(normalizeTagName("  生成\n AI ")).toBe("生成 AI");
    expect(normalizeTagName(" \u3000")).toBeNull();
  });
});

/**
 * Any mix of actions: what is shown while they are made one by one is what the
 * recorded events add up to, and undoing the last one restores what was before
 * it, down to the articles nobody had decided about.
 */
test("random histories add up to what was shown, and undo is exact", () => {
  for (let seed = 1; seed <= 300; seed++) {
    let state = seed * 2654435761;
    const random = () => {
      state = (Math.imul(state ^ (state >>> 15), 2246822507) + 0x9e3779b9) | 0;
      return ((state >>> 0) % 100_000) / 100_000;
    };
    const pick = <T>(of: T[]): T => of[Math.floor(random() * of.length)] as T;

    const items = Array.from({ length: 8 }, (_, index) => `i${index}`);
    const byModel = new Set<string>();
    const tags = new Map<string, Tagging["tags"][0]>();
    const decisions = new Map<string, Tagging["decisions"][0]>();
    const recorded: TagEvent[] = [];
    let step = 0;

    const apply = (changes: TagChange[]): string => {
      step += 1;
      const op = `op${step}`;
      const events = changes.map(
        (change, nth) =>
          ({
            eventId: `${step}-${nth}`,
            at: new Date(step),
            op,
            userId: USER,
            ...change,
          }) as TagEvent,
      );
      recorded.push(...events);
      const next = foldTagging(events, {
        tags: [...tags.values()],
        decisions: [...decisions.values()],
        rejections: [],
      });
      for (const one of next.tags) tags.set(one.tagId, one);
      for (const one of next.decisions) decisions.set(`${one.itemId} ${one.tagId}`, one);
      return op;
    };
    const live = () => [...tags.values()].filter(({ value }) => !value.deleted);
    const carries = (itemId: string, tagId: string) =>
      isTagged(
        decisions.get(`${itemId} ${tagId}`)?.value ?? null,
        byModel.has(`${itemId} ${tagId}`),
      );
    const shown = () =>
      live()
        .map(({ tagId, value }) => [
          tagId,
          value.tag.name,
          items.filter((item) => carries(item, tagId)),
        ])
        .toSorted();
    const decided = () =>
      [...decisions.values()]
        .filter(({ value }) => value !== null)
        .map(({ itemId, tagId, value }) => [itemId, tagId, value])
        .toSorted();

    for (const id of ["a", "b", "c"]) apply([{ kind: "create_tag", tagId: id, tag: tag(id) }]);
    for (let turn = 0; turn < 20 && live().length >= 2; turn++) {
      const { tagId, value } = pick(live());
      if (random() < 0.2) {
        byModel.add(`${pick(items)} ${tagId}`);
        continue;
      }
      const before = [shown(), decided()];
      const kind = pick(["tag", "tag", "untag", "rename", "merge", "delete"]);
      let op: string;
      if (kind === "tag" || kind === "untag") {
        const some = items.filter(() => random() < 0.5);
        op = apply(some.map((itemId) => ({ kind, tagId, itemId })));
      } else if (kind === "rename") {
        op = apply([{ kind: "update_tag", tagId, tag: { ...value.tag, name: `n${turn}` } }]);
      } else if (kind === "delete") {
        op = apply([{ kind: "delete_tag", tagId, mergedInto: null }]);
      } else {
        const into = pick(live().filter((other) => other.tagId !== tagId)).tagId;
        const either = items.filter((item) => carries(item, tagId) || carries(item, into));
        op = apply([
          ...either
            .filter((itemId) => !carries(itemId, into))
            .map((itemId) => ({ kind: "tag", tagId: into, itemId }) as const),
          { kind: "delete_tag", tagId, mergedInto: into },
        ]);
        expect(items.filter((item) => carries(item, into))).toEqual(either);
      }
      if (random() < 0.5) {
        apply([
          ...[...decisions.values()].filter((one) => one.op === op).map(undoneDecision),
          ...[...tags.values()].filter((one) => one.op === op).map(undoneTag),
        ]);
        expect([shown(), decided()]).toEqual(before);
      }
    }

    const rebuilt = foldTagging([
      ...recorded.toReversed(),
      ...recorded.filter(() => random() < 0.2),
    ]);
    const byKey = <T extends { tagId: string; itemId?: string }>(list: Iterable<T>) =>
      [...list].toSorted((a, b) => (`${a.itemId} ${a.tagId}` < `${b.itemId} ${b.tagId}` ? -1 : 1));
    expect(byKey(rebuilt.tags)).toEqual(byKey(tags.values()));
    expect(byKey(rebuilt.decisions)).toEqual(byKey(decisions.values()));
  }
});
