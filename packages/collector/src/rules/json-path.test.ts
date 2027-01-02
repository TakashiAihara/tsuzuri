import { describe, expect, test } from "bun:test";

import { RuleError } from "./fields.ts";
import { compileIsGone, compileJsonPath, parseJson } from "./json-path.ts";

const DOCUMENT = {
  title: "top",
  "@type": "Thing",
  data: {
    items: [
      { id: 1, tags: ["a", "b"] },
      { id: 2, "og:title": "two" },
    ],
  },
  "a.b": "dotted",
  "it's": "quoted",
  'say "é"\n\\': "escaped",
};

describe("compileJsonPath", () => {
  test.each([
    ["title", ["top"]],
    ["$.title", ["top"]],
    ["@.title", ["top"]],
    ["data.items[0].id", [1]],
    ["data.items[-1].id", [2]],
    ["data.items[*].id", [1, 2]],
    ["data.items.*.id", [1, 2]],
    ["data.items[*].tags[*]", ["a", "b"]],
    ["data.items[1]['og:title']", ["two"]],
    ['data["items"][1]["og:title"]', ["two"]],
    ["@type", ["Thing"]],
    ["['a.b']", ["dotted"]],
    ["['it\\'s']", ["quoted"]],
    ['["it\'s"]', ["quoted"]],
    [String.raw`['say "\u00e9"\n\\']`, ["escaped"]],
    [String.raw`["say \"é\"\n\\"]`, ["escaped"]],
    ["@", [DOCUMENT]],
    // Nothing there is nothing found, however deep.
    ["data.none.id", []],
    ["data.items[9]", []],
    ["title.length", []],
    ["data.items.length", []],
    ["toString", []],
  ])("%s", (path, found) => {
    expect(compileJsonPath(path)(DOCUMENT)).toEqual(found);
  });

  test.each([
    ["$..id", "not supported"],
    ["items[?(@.id > 1)]", "filters are not supported"],
    ["items[", "cannot be read"],
    ["a b", "cannot be read"],
    ["items[*]x", "cannot be read"],
    ["a..b", "not supported"],
    [String.raw`['a\d']`, "cannot be read"],
    [String.raw`["\u00g0"]`, "cannot be read"],
  ])("%s is refused", (path, message) => {
    expect(() => compileJsonPath(path)).toThrow(RuleError);
    expect(() => compileJsonPath(path)).toThrow(message);
  });
});

test.each([
  ["items[*]", { items: [] }, false],
  ["items[*]", { items: null }, true],
  ["items[*]", { error: "x" }, true],
  ["groups[*].items[*]", { groups: [] }, false],
  ["groups[*].items[*]", { groups: [{ items: [] }] }, false],
  ["groups[*].items[*]", { groups: [{ moved: [] }] }, true],
  ["data.*.items[*]", { data: { error: "x" } }, true],
])("%s in %j is gone: %p", (path, document, gone) => {
  expect(compileIsGone(path)(document)).toBe(gone);
});

test("a number that JavaScript would round keeps the digits it was written with", () => {
  expect(parseJson('{"id": 1234567890123456789, "price": 1.10, "n": 5}')).toEqual({
    id: "1234567890123456789",
    price: "1.10",
    n: 5,
  });
});
