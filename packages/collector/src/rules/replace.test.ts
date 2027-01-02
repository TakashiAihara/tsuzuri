import { describe, expect, test } from "bun:test";

import { compileReplacement } from "./replace.ts";

describe("compileReplacement", () => {
  const patterns = [
    "b",
    "(b)(c)?",
    "(?<year>\\d+)-(?<rest>x)?",
    "",
    "(?=c)",
    "$",
    "a|b",
    "(a)|(b)",
  ];
  const replacements = [
    "",
    "plain",
    "$&$&",
    "[$1]",
    "$2$1",
    "$12|$01|$10|$0|$00|$3",
    "$$1",
    "$`<$'>",
    "$<year>.$<none>.$<",
    "$",
    "$x$$$&",
  ];
  const values = ["", "abcabc", "2026-x 27-", "$1 b"];

  test("writes what the engine's own writes", () => {
    for (const pattern of patterns) {
      for (const replacement of replacements) {
        for (const value of values) {
          expect([
            pattern,
            replacement,
            compileReplacement(pattern, replacement, 1000)(value),
          ]).toEqual([pattern, replacement, value.replace(new RegExp(pattern, "g"), replacement)]);
        }
      }
    }
  });

  test("a result may be as long as allowed, and no longer", () => {
    expect(compileReplacement("a", "bb", 6)("aaa")).toBe("bbbbbb");
    expect(compileReplacement("a", "bb", 5)("aaa")).toBeNull();
    // One that was longer is fine once it is cut.
    expect(compileReplacement("^a+", "", 2)("aaaab")).toBe("b");
    expect(compileReplacement("^a", "", 2)("aaaab")).toBeNull();
    // So is one that is longer on the way.
    expect(compileReplacement("a|bbbb", "xx", 5)("abbbb")).toBe("xxxx");
  });

  test("a pattern is not run before there is a value", () => {
    const startedAt = performance.now();
    compileReplacement("(?:()|()){30}b", "$1", 1000);
    expect(performance.now() - startedAt).toBeLessThan(100);
  });

  test("gigabytes are not written to find out that they are too many", () => {
    const text = "x".repeat(4_000_000);
    const before = process.memoryUsage.rss();
    for (const [pattern, replacement] of [
      ["$", "$`".repeat(500)],
      ["(?=x)", "y".repeat(1000)],
      [".", "$&".repeat(500)],
    ] as const) {
      expect(compileReplacement(pattern, replacement, 5_000_000)(text)).toBeNull();
    }
    expect(process.memoryUsage.rss() - before).toBeLessThan(500_000_000);
  });
});
