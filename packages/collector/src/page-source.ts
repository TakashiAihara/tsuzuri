import { defineSource, type FetchResult, type PageRule, pageRuleSchema } from "@tsuzuri/core";

import { fetchDocument } from "./fetch-document.ts";
import {
  openable,
  type ReadableDocument,
  type ReadResult,
  readApart,
  readable,
} from "./read-apart.ts";
import { parseRule } from "./rules/check.ts";
import { RuleError } from "./rules/fields.ts";
import { compileJsonRows } from "./rules/json-rows.ts";
import type { RowReader } from "./rules/rows.ts";
import { compileXPathRows } from "./rules/xpath-rows.ts";

/** More than any list of articles. */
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

/** Read what was fetched as the rule says. */
export function readPage(rule: PageRule, document: ReadableDocument): ReadResult {
  const { items, baseUrl, misfit } = compile(rule).read(document, new Date());
  if (misfit) return { error: misfit };
  // Resolved here because only here it is known where the page really is.
  return openable(items, baseUrl, { required: true });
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
      maxBytes: MAX_BYTES,
    });
    if (document.status !== "fetched") return document;
    const read = await readApart({ kind: "rule", rule, document: readable(document) }, ctx.signal);
    // Kept trying: either the site or the rule may be put right.
    if ("error" in read) return { status: "failed", error: read.error, retryable: true };
    return { status: "fetched", items: read.items, ...document.validators };
  },
});
