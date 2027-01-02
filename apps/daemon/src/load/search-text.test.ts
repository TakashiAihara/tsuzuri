import { describe, expect, test } from "bun:test";

import { toSearchText } from "./search-text.ts";

describe("toSearchText", () => {
  test("joins the title and the body with markup, scripts and styles stripped", () => {
    expect(
      toSearchText(
        "Title",
        "<p>Hello <b>World</b></p><script>alert(1)</script><style>p{}</style>&amp; more",
        "ignored summary",
      ),
    ).toBe("Title Hello World more");
  });

  test("falls back to the summary when there is no body, and copes with no title", () => {
    expect(toSearchText(null, null, "  Short\n text ")).toBe("Short text");
  });

  test("is empty when the item has no text at all", () => {
    expect(toSearchText(null, null, null)).toBe("");
  });

  test("cuts a pile of combining marks, which would hold up the load", () => {
    expect(toSearchText(null, null, `a${"\u0301\u0323".repeat(50_000)}`)).toHaveLength(31);
  });
});
