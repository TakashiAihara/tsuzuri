import type { FieldRules, ItemField, PageRule } from "@tsuzuri/core";
import type { DefaultTreeAdapterTypes } from "parse5";

import { decodeBody } from "../decode.ts";
import { escapeText, htmlOf, meaningOf, outerHtml, parsePage } from "../html.ts";
import { RuleError, type SelectorLanguage } from "./fields.ts";
import { compileRowReader, type RowReader } from "./rows.ts";
import { compileXPath, XNode } from "./xpath.ts";

/** An element of a page, and what the addresses in it are relative to. */
type PageRow = { node: XNode<DefaultTreeAdapterTypes.Node>; baseUrl: string };

type XPathRows = Extract<PageRule["rows"], { type: "xpath" }>;

const PURPOSE: Partial<Record<ItemField, "url" | "image" | "date">> = {
  url: "url",
  image: "image",
  publishedAt: "date",
};

const selectors: SelectorLanguage<PageRow> = (selector, field) => {
  // The most common slip in XPath, and one that looks right at first: every
  // article gets the title of the first one.
  if (selector.startsWith("/")) {
    throw new RuleError(
      `"${selector}" starts from the top of the page, not from the row; write ".${selector}" ` +
        `for this row, or "(${selector})" if it is the whole page you mean`,
    );
  }
  const expression = compileXPath(selector, { html: true });
  return ({ node, baseUrl }) => {
    const result = expression.evaluate(node);
    if ("value" in result) return field === "content" ? escapeText(result.value) : result.value;
    if (field === "content") return result.nodes.map((found) => htmlOf(found, baseUrl)).join("\n");
    const purpose = PURPOSE[field] ?? "text";
    // The first that says something: an empty element is no answer.
    for (const found of result.nodes) {
      const value = meaningOf(found, purpose);
      if (value.trim()) return value;
    }
    return null;
  };
};

export function compileXPathRows(rule: XPathRows, fields: FieldRules): RowReader {
  const each = compileXPath(rule.each, { html: true });
  if ("value" in each.evaluate(XNode.document())) {
    throw new RuleError(`rows.each: "${rule.each}" computes a value; it has to select elements`);
  }
  return compileRowReader<PageRow>({
    accept: "text/html, application/xhtml+xml;q=0.9, */*;q=0.8",
    allowEmpty: rule.allowEmpty ?? false,
    fields,
    language: selectors,
    split({ body, contentType, url }) {
      const page = parsePage(decodeBody(body, contentType).text, url);
      const result = each.evaluate(page.tree);
      const nodes = "nodes" in result ? result.nodes : [];
      return {
        rows: nodes.map((node) => ({ node, baseUrl: page.baseUrl })),
        baseUrl: page.baseUrl,
        // The title tells a login page or a "just a moment" from a redesign.
        emptiness: () =>
          `rows.each (${rule.each}) found nothing on the page` +
          (page.title ? `, whose title is "${page.title.slice(0, 80)}"` : ""),
      };
    },
    deliver: ({ node }) => ({ html: outerHtml(node) }),
  });
}
