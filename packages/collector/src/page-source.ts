import {
  defineSource,
  type FetchResult,
  type PageRule,
  pageRuleSchema,
  resolveImageUrl,
  resolveUrl,
} from "@tsuzuri/core";

import { fetchDocument } from "./fetch-document.ts";
import { parseRule } from "./rules/check.ts";
import { RuleError } from "./rules/fields.ts";
import { compileJsonRows } from "./rules/json-rows.ts";
import type { RowReader } from "./rules/rows.ts";
import { compileXPathRows } from "./rules/xpath-rows.ts";

/**
 * More than any list of articles. Reading a page takes time that grows faster
 * than the page, and nothing else is done meanwhile.
 */
const MAX_BYTES = 10_000_000;

/** Every way of splitting a document into rows is a case here. */
function compile({ rows, fields }: PageRule): RowReader {
  switch (rows.type) {
    case "xpath":
      return compileXPathRows(rows, fields);
    case "json":
      return compileJsonRows(rows, fields);
  }
}

/**
 * Builtin source for what is not a feed: a rule says how the content is split
 * into rows and where in a row the fields of an article are.
 */
export const pageSource = defineSource({
  kind: "rule",
  id: "builtin:page",

  checkConfig(config) {
    const rule = parseRule(pageRuleSchema, config);
    compile(rule);
    return rule;
  },

  async fetchItems(ctx): Promise<FetchResult> {
    let rule: PageRule;
    let reader: RowReader;
    try {
      rule = parseRule(pageRuleSchema, ctx.config);
      reader = compile(rule);
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      return { status: "failed", error: error.message, retryable: false };
    }

    const document = await fetchDocument(ctx, {
      headers: { accept: reader.accept },
      ...(rule.fetch?.robots === "ignore" ? { robots: false } : {}),
      ...(rule.fetch ? { additions: rule.fetch } : {}),
    });
    if (document.status !== "fetched") return document;
    if (document.body.length > MAX_BYTES) {
      const error = `the document has ${document.body.length} bytes, and more than ${MAX_BYTES} are not read`;
      return { status: "failed", error, retryable: true };
    }

    let read: ReturnType<RowReader["read"]>;
    try {
      read = reader.read(document, new Date());
    } catch (error) {
      // What came is not what the rule expects. It may be tomorrow.
      if (!(error instanceof RuleError)) throw error;
      return { status: "failed", error: error.message, retryable: true };
    }
    const { items: found, baseUrl, misfit } = read;
    // Resolved here because only here it is known where the page really is.
    const items = found.flatMap((item) => {
      const url = resolveUrl(item.url, baseUrl);
      if (!url) return [];
      const imageUrl = item.imageUrl ? resolveImageUrl(item.imageUrl, baseUrl) : null;
      return [{ ...item, url, imageUrl }];
    });
    const example = found[0]?.url;
    const failure =
      misfit ??
      (found.length > 0 && items.length === 0
        ? `fields.url found nothing that can be opened, for example "${example?.slice(0, 80)}"`
        : null);
    // Kept trying: either the site or the rule may be put right.
    if (failure) return { status: "failed", error: failure, retryable: true };
    return { status: "fetched", items, ...document.validators };
  },
});
