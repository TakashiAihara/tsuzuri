import { describe, expect, test } from "bun:test";

import { changeLabels, normalizeLabel, normalizeLabels } from "./label.ts";

describe("normalizeLabel", () => {
  test("collapses whitespace, ideographic space included, and trims", () => {
    expect(normalizeLabel("  Home \n lab ")).toBe("Home lab");
    expect(normalizeLabel("技術\u3000ブログ")).toBe("技術 ブログ");
  });

  test("composes, so a decomposed name is the same label", () => {
    expect(normalizeLabel("カ\u3099ジェット")).toBe("ガジェット");
  });

  test("has nothing left of a blank name", () => {
    expect(normalizeLabel("")).toBeNull();
    expect(normalizeLabel(" \t\u3000")).toBeNull();
  });

  test("keeps case", () => {
    expect(normalizeLabel("AI")).toBe("AI");
  });
});

describe("normalizeLabels", () => {
  test("holds each label once, in a fixed order, without blanks", () => {
    expect(normalizeLabels(["news", " AI", "", "news ", "ai"])).toEqual(["AI", "ai", "news"]);
  });
});

describe("changeLabels", () => {
  test("adds and removes only what it names", () => {
    expect(changeLabels(["a", "b"], { add: ["c"], remove: ["a"] })).toEqual(["b", "c"]);
  });

  test("matches names in their stored form", () => {
    expect(changeLabels(["home lab"], { remove: [" home  lab "] })).toEqual([]);
    expect(changeLabels(["home lab"], { add: ["home  lab"] })).toEqual(["home lab"]);
  });

  test("a name both removed and added is present", () => {
    expect(changeLabels(["a"], { add: ["a"], remove: ["a"] })).toEqual(["a"]);
  });

  test("an empty change changes nothing", () => {
    expect(changeLabels(["b", "a"], {})).toEqual(["a", "b"]);
  });
});
