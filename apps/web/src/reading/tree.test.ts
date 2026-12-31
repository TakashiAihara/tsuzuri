import { describe, expect, test } from "bun:test";
import type { Source, Tag, UnreadResponse } from "@tsuzuri/api";

import { buildTree, feedName, nextUnread, stepLine, visibleLines } from "./tree.ts";

const feed = (id: string, labels: string[]) =>
  ({ id, title: id, url: `https://${id}.example/feed`, labels }) as Source;

const sources = [
  feed("b", ["News", "Tech"]),
  feed("a", ["News"]),
  feed("loose", []),
  feed("c", ["Tech"]),
];
const counts: UnreadResponse = {
  total: 6,
  labels: [{ label: "Tech", unread: 3 }],
  sources: [
    { id: "b", unread: 1 },
    { id: "c", unread: 2 },
    { id: "loose", unread: 3 },
  ],
};
const tree = buildTree(sources, counts);
const names = (expanded: string[]) => visibleLines(tree, new Set(expanded)).map((line) => line.key);

describe("the sidebar", () => {
  test("tags stand between everything and the labels, and lead nowhere once they are read", () => {
    const tags = ["zig", "Rust"].map((name) => ({ id: name, name, unread: 1 }) as Tag);
    const tagged = buildTree(sources, counts, tags);
    expect(visibleLines(tagged, new Set()).map((line) => line.key)).toEqual([
      "all",
      "tag:Rust",
      "tag:zig",
      "label:News",
      "label:Tech",
      "/feed:loose",
    ]);
    expect(nextUnread(tagged, { kind: "tag", id: "Rust" })).toBeNull();
    expect(nextUnread(tagged, { kind: "all" })?.name).toBe("Tech");
  });

  test("a feed stands under each of its labels, sorted by name", () => {
    expect(tree.labels.map((node) => [node.label, node.feeds.map((f) => f.name)])).toEqual([
      ["News", ["a", "b"]],
      ["Tech", ["b", "c"]],
    ]);
    expect(tree.unfiled.map((node) => node.name)).toEqual(["loose"]);
  });

  test("a feed without a title goes by its address", () => {
    expect(feedName({ title: null, url: "https://www.e.example/feed/" })).toBe("e.example/feed");
  });

  test("the keys pass over what is folded away", () => {
    expect(names([])).toEqual(["all", "label:News", "label:Tech", "/feed:loose"]);
    expect(names(["Tech"])).toEqual([
      "all",
      "label:News",
      "label:Tech",
      "Tech/feed:b",
      "Tech/feed:c",
      "/feed:loose",
    ]);
    const lines = visibleLines(tree, new Set());
    expect(stepLine(lines, null, 1)?.key).toBe("all");
    expect(stepLine(lines, "label:Tech", 1)?.key).toBe("/feed:loose");
    expect(stepLine(lines, "/feed:loose", 1)?.key).toBe("/feed:loose");
    expect(stepLine(lines, "all", -1)?.key).toBe("all");
  });
});

describe("where to read on", () => {
  test("goes to the next label with something unread, then to loose feeds, then around", () => {
    expect(nextUnread(tree, { kind: "label", label: "News" })?.name).toBe("Tech");
    expect(nextUnread(tree, { kind: "label", label: "Tech" })?.name).toBe("loose");
    expect(nextUnread(tree, { kind: "feed", id: "loose" })?.name).toBe("b");
  });

  test("from a feed goes to a feed", () => {
    expect(nextUnread(tree, { kind: "feed", id: "a" })?.name).toBe("b");
    expect(nextUnread(tree, { kind: "feed", id: "b" })?.name).toBe("c");
  });

  test("is nowhere when all is read, and never where one already is", () => {
    expect(nextUnread(buildTree(sources, undefined), { kind: "all" })).toBeNull();
    const only = buildTree([feed("a", [])], { ...counts, sources: [{ id: "a", unread: 1 }] });
    expect(nextUnread(only, { kind: "feed", id: "a" })).toBeNull();
  });
});
