import { describe, expect, test } from "bun:test";

import { RuleError } from "./fields.ts";
import { compileXPath, XNode, type XPathOptions } from "./xpath.ts";

function tree(): XNode {
  const item = XNode.document().appendElement("item");
  item.setAttribute("n", "1");
  for (const url of ["u1", "u2"]) {
    const thumbnail = item.appendElement("media:thumbnail");
    thumbnail.setAttribute("url", url);
    thumbnail.appendText(`text of ${url}`);
  }
  item.appendElement("Title").appendText("  Hello ");
  return item;
}

function evaluate(expression: string, options: XPathOptions = {}): string[] | string {
  const result = compileXPath(expression, options).evaluate(tree());
  return "nodes" in result ? result.nodes.map((node) => node.text) : result.value;
}

describe("compileXPath", () => {
  test.each<[string, string[] | string]>([
    ["media:thumbnail/@url", ["u1", "u2"]],
    ["media:thumbnail[2]", ["text of u2"]],
    // Document order, whatever order the parts are written in.
    ["Title | media:thumbnail[@url='u2']/@url | @n", ["1", "u2", "  Hello "]],
    ["Title/preceding-sibling::*[1]/@url", ["u2"]],
    ["/item/Title/text()", ["  Hello "]],
    ["../item/@n", ["1"]],
    ["nothing", []],
    ["title", []],
    ["normalize-space(Title)", "Hello"],
    ["substring-after(media:thumbnail/@url, 'u')", "1"],
    ["count(*)", "3"],
    ["4-count(*)", "1"],
  ])("%s", (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected);
  });

  test("names match in any case in HTML", () => {
    expect(evaluate("TITLE", { html: true })).toEqual(["  Hello "]);
  });

  test.each([
    ["//[", /not XPath 1\.0/],
    ["", /not XPath 1\.0/],
    ["a/", /not XPath 1\.0/],
    // Inside a predicate that nothing reaches while it is checked.
    ["//a[lower-case(.) = 'x']", /calls lower-case\(\)/],
    ["contains(a)", /contains expects/],
    ["$x", /variable/],
    ["//a[contains()]", /contains expects/],
    ["//a[b[$x = 1]]/c", /variable/],
  ])("refuses %s", (expression, message) => {
    expect(() => compileXPath(expression)).toThrow(RuleError);
    expect(() => compileXPath(expression)).toThrow(message);
  });

  test.each([
    "//a[position() = last()]/b[count(c) > 1]",
    "//a[sum(b/@n) div 2 > number(@x)]",
    "id('a')/b[name() = concat('x', local-name(..))]",
    "//text()[normalize-space()]",
  ])("%s is right, though nothing here has it", (expression) => {
    expect(() => compileXPath(expression)).not.toThrow();
  });

  test("a bracket in a text is not a call", () => {
    expect(() => compileXPath("a[contains(., 'f(x)') and (b or c)]/child::text()")).not.toThrow();
  });
});
