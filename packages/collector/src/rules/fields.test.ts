import { describe, expect, test } from "bun:test";
import { type FieldRules, type RawItem, rawItemSchema } from "@tsuzuri/core";

import { compileFields, parseTemplate, RuleError, type SelectorLanguage } from "./fields.ts";

const NOW = new Date("2026-12-31T12:00:00Z");

/** Rows are plain objects here, and a selector is a key. */
type Row = Record<string, string>;
const keys: SelectorLanguage<Row> = (selector) => {
  if (selector === "broken") throw new RuleError("cannot be read");
  return (row) => row[selector] ?? null;
};

const base: RawItem = rawItemSchema.parse({ url: "https://e.com/1", title: "From the feed" });

function fill(rules: FieldRules, row: Row): RawItem {
  return compileFields(rules, keys).fill(row, base, NOW);
}

describe("filling fields", () => {
  test("changes the fields the rules name and leaves the rest", () => {
    expect(fill({ author: { from: "by" } }, { by: "Ada" })).toEqual({ ...base, author: "Ada" });
  });

  test("the first selector that finds something counts", () => {
    const rules: FieldRules = { image: { from: ["lazy", "src"] } };
    expect(fill(rules, { lazy: "l", src: "s" }).imageUrl).toBe("l");
    expect(fill(rules, { lazy: "  ", src: "s" }).imageUrl).toBe("s");
    expect(fill(rules, {}).imageUrl).toBeNull();
  });

  test("a template is written around values, and is nothing without one of them", () => {
    const rules: FieldRules = { url: { template: "https://e.com/{ section }/{id}?q={{x}}" } };
    expect(fill(rules, { section: "news", id: " 7 " }).url).toBe("https://e.com/news/7?q={x}");
    expect(fill(rules, { section: "news" }).url).toBe("");
  });

  test.each([
    ["https://e.com/log?v={id}", "C# 13 & more", "https://e.com/log?v=C%23%2013%20%26%20more"],
    ["https://e.com/{id}", "C# at 100%", "https://e.com/C%23%20at%20100%25"],
    ["https://e.com/{id}", "What? Now", "https://e.com/What%3F%20Now"],
    ["https://e.com/{id}", "Why?", "https://e.com/Why%3F"],
    ["https://e.com/{id}", "C#", "https://e.com/C%23"],
    ["https://e.com/?q={id}", "cut \ud83d", "https://e.com/?q=cut%20%EF%BF%BD"],
    ["https://e.com/{id}", "view.php?id=1", "https://e.com/view.php?id=1"],
    ["https://e.com/{id}", "%E6%97%A5/a", "https://e.com/%E6%97%A5/a"],
    ["https://e.com{id}", "/a?b=1#c", "https://e.com/a?b=1#c"],
    ["{id}&x=1", "https://e.com/?a=1", "https://e.com/?a=1&x=1"],
  ])("what goes into the address %s stays in its place: %s", (template, id, url) => {
    expect(fill({ url: { template } }, { id }).url).toBe(url);
    expect(fill({ title: { template: "{id}" } }, { id }).title).toBe(id);
  });

  test("a template without selectors is a fixed value", () => {
    expect(fill({ author: { template: "NHK" } }, {}).author).toBe("NHK");
  });

  test("replacements run in order on the tidied value, everywhere they match", () => {
    const rules: FieldRules = {
      title: {
        from: "t",
        replace: [
          { pattern: "^NEW ", with: "" },
          { pattern: "(\\d+)円", with: "¥$1" },
        ],
      },
    };
    expect(fill(rules, { t: "\n   NEW\n  100円 200円 " }).title).toBe("¥100 ¥200");
  });

  test("a rule that writes more than any article holds is refused", () => {
    const t = "x".repeat(1_000_000);
    expect(() =>
      fill({ title: { from: "t", replace: [{ pattern: "x", with: "$&".repeat(9) }] } }, { t }),
    ).toThrow("fields.title: replace made it longer than");
    expect(() => fill({ title: { template: "{t}".repeat(9) } }, { t })).toThrow(
      "fields.title: template made it longer than",
    );
    // What counts is the address as it is written, in which a space is three.
    const url = { template: "https://e.com/{t}" };
    expect(() => fill({ url }, { t: "a b ".repeat(700_000) })).toThrow(
      "fields.url: template made it longer than",
    );
  });

  test("without an origin the value of the feed is what is changed", () => {
    expect(fill({ title: { replace: [{ pattern: "From ", with: "" }] } }, {}).title).toBe(
      "the feed",
    );
  });

  test("the body keeps its white space", () => {
    expect(fill({ content: { from: "c" } }, { c: " <pre>a\n  b</pre> " }).contentHtml).toBe(
      "<pre>a\n  b</pre>",
    );
  });

  test("a date is read in the zone of the rule, and passed on as it is when it cannot be", () => {
    const rules: FieldRules = { publishedAt: { from: "d", timezone: "Asia/Tokyo" } };
    expect(fill(rules, { d: "2026.12.31" }).publishedAtRaw).toBe("2026-12-30T15:00:00.000Z");
    expect(fill(rules, { d: "soon" }).publishedAtRaw).toBe("soon");
  });

  test("a selector that cannot be read is named with its field", () => {
    expect(() => compileFields({ title: { from: ["a", "broken"] } }, keys)).toThrow(
      "fields.title: cannot be read",
    );
  });
});

describe("parseTemplate", () => {
  test.each(["{", "a}", "{}", "x{ }y", "{a}}b"])("refuses %s", (template) => {
    expect(() => parseTemplate(template)).toThrow(RuleError);
  });
});

describe("noticing that the rules no longer fit", () => {
  const misfit = (rules: FieldRules, rows: Row[]) => {
    const fields = compileFields(rules, keys);
    return fields.misfit(
      rows.map((row) => fields.fill(row, base, NOW)),
      NOW,
      "https://example.com/news/",
    );
  };

  test("a field missing from some rows is no reason", () => {
    expect(misfit({ title: { from: "t" } }, [{}, { t: "x" }])).toBeNull();
  });

  test("a title, a URL or a date missing from all of them is", () => {
    for (const field of ["title", "url", "publishedAt"] as const) {
      expect(misfit({ [field]: { from: ["a", "b"] } }, [{}, {}])).toBe(
        `fields.${field} (a, b) found nothing in any of 2 rows`,
      );
    }
  });

  test("a field that a list can do without is not", () => {
    expect(misfit({ image: { from: "i" }, author: { from: "a" } }, [{}, {}])).toBeNull();
  });

  test("dates none of which can be read are, with one of them", () => {
    expect(misfit({ publishedAt: { from: "d" } }, [{ d: "12/31" }, { d: "soon" }])).toMatch(
      /no date that can be read, for example "12\/31"/,
    );
  });

  test("rows that all link to one page are", () => {
    const rules: FieldRules = { url: { from: "u" } };
    expect(misfit(rules, [{ u: "/log#v1" }, { u: "/log#v2" }])).toMatch(/the same page in all 2/);
    expect(misfit(rules, [{ u: "/log?v=1" }, { u: "/log?v=2" }])).toBeNull();
    expect(misfit(rules, [{ u: "/log#v1" }])).toBeNull();
    expect(misfit(rules, [{ u: "1" }, { u: "https://example.com/news/1" }])).toMatch(/same page/);
    expect(misfit(rules, [{ u: "1" }, { u: "/1" }])).toBeNull();
  });

  test("no rows at all are not", () => {
    expect(misfit({ title: { from: "t" } }, [])).toBeNull();
  });
});
