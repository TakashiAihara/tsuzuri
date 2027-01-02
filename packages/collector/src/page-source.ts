import {
  defineSource,
  type FetchResult,
  type PageRule,
  pageRuleSchema,
  type SourceContext,
} from "@tsuzuri/core";

import { fetchDocument } from "./fetch-document.ts";
import { fetchObjects } from "./fetch-objects.ts";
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
import { compileParquetRows } from "./rules/parquet-rows.ts";
import type { RowReader } from "./rules/rows.ts";
import { compileXPathRows } from "./rules/xpath-rows.ts";

/** More than any list of articles. A table is packed, and comes with columns no rule asks for. */
const MAX_BYTES = { xpath: 10_000_000, json: 10_000_000, parquet: 50_000_000 } as const;

/** Every way of splitting a document into rows is a case here. */
function compile({ rows, fields }: PageRule): RowReader {
  switch (rows.type) {
    case "xpath":
      return compileXPathRows(rows, fields);
    case "json":
      return compileJsonRows(rows, fields);
    case "parquet":
      return compileParquetRows(rows, fields);
  }
}

/** Read what was fetched as the rule says. */
export async function readPage(rule: PageRule, documents: ReadableDocument[]): Promise<ReadResult> {
  const { items, baseUrl, misfit } = await compile(rule).read(documents, new Date());
  if (misfit) return { error: misfit };
  // Resolved here because only here it is known where the page really is. Nothing
  // is beside an object in a bucket that its relative addresses could mean.
  const base = rule.fetch?.type === "s3" ? "" : baseUrl;
  return openable(items, base, { required: true });
}

/** Every way of having the content is a case here. */
async function fetchDocuments(ctx: SourceContext, rule: PageRule, { accept }: RowReader) {
  const maxBytes = MAX_BYTES[rule.rows.type];
  if (rule.fetch?.type === "s3") {
    return fetchObjects(ctx, rule.fetch, {
      maxBytes,
      allowEmpty: rule.rows.allowEmpty ?? false,
    });
  }
  const document = await fetchDocument(ctx, {
    headers: { accept },
    ...(rule.fetch?.robots === "ignore" ? { robots: false } : {}),
    ...(rule.fetch ? { additions: rule.fetch } : {}),
    maxBytes,
  });
  if (document.status !== "fetched") return document;
  return { status: document.status, documents: [document], validators: document.validators };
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

    const fetched = await fetchDocuments(ctx, rule, reader);
    if (fetched.status !== "fetched") return fetched;
    const documents = fetched.documents.map(readable);
    const read = await readApart({ kind: "rule", rule, documents }, ctx.signal);
    // Kept trying: either the site or the rule may be put right.
    if ("error" in read) return { status: "failed", error: read.error, retryable: true };
    return { status: "fetched", items: read.items, ...fetched.validators };
  },
});
