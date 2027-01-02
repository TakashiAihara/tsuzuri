import { type FetchedItem, type FieldRules, type RawItem, rawItemSchema } from "@tsuzuri/core";

import type { ReadableDocument } from "../read-apart.ts";
import { compileFields, RuleError, type SelectorLanguage } from "./fields.ts";

/** What was fetched, split into rows, with the fields of each row filled in. */
export type RowItems = {
  items: FetchedItem[];
  /** What relative addresses in the rows are relative to. */
  baseUrl: string;
  /** Why the rows show that the rule does not fit what was fetched, or null. */
  misfit: string | null;
};

/** Reads one format. Compiling a rule into one is what finds the mistakes in it. */
export type RowReader = {
  /** The Accept header, for a site that has the same thing in several formats. */
  accept: string;
  /** Several documents are one list: a rule fits them together or not at all. */
  read: (documents: ReadableDocument[], fetchedAt: Date) => Promise<RowItems>;
};

/** Documents split into rows, by whatever way their format has. */
export type Split<Row> = {
  rows: Row[];
  baseUrl: string;
  /** What to say when there are no rows. */
  emptiness: () => string;
};

/** For a format in which a document says all there is to know about its rows. */
export function splitEach<Row>(
  split: (document: ReadableDocument) => Split<Row>,
): (documents: ReadableDocument[]) => Split<Row> {
  return (documents) => {
    const parts = documents.map(split);
    return {
      rows: parts.flatMap(({ rows }) => rows),
      baseUrl: parts[0]?.baseUrl ?? "",
      emptiness: () => parts[0]?.emptiness() ?? "there is nothing to read",
    };
  };
}

const EMPTY_ITEM: RawItem = rawItemSchema.parse({ url: "" });

/**
 * Longest record of what a row was. A rule can take half a page for a row, and
 * that would be stored with every article made of it.
 */
const MAX_DELIVERED_LENGTH = 100_000;
/**
 * Longest all items may be together. What was fetched is smaller by far, but a
 * table can have one long text in every row and hold it once, and so can a
 * template.
 */
const MAX_TOTAL_LENGTH = 50_000_000;

export function compileRowReader<Row>(options: {
  accept: string;
  allowEmpty: boolean;
  fields: FieldRules;
  language: SelectorLanguage<Row>;
  split: (documents: ReadableDocument[]) => Split<Row> | Promise<Split<Row>>;
  /** The row as it was, for the record. */
  deliver: (row: Row) => unknown;
}): RowReader {
  const fields = compileFields(options.fields, options.language);
  return {
    accept: options.accept,
    async read(documents, fetchedAt) {
      const { rows, baseUrl, emptiness } = await options.split(documents);
      let total = 0;
      const items = rows.map((row) => {
        const item = fields.fill(row, EMPTY_ITEM, fetchedAt);
        const delivered = shortEnough(options.deliver(row));
        for (const value of Object.values(item)) total += value?.length ?? 0;
        total += delivered.length;
        if (total > MAX_TOTAL_LENGTH) {
          throw new RuleError(`the articles have more than ${MAX_TOTAL_LENGTH} characters in all`);
        }
        return { ...item, delivered: delivered.value };
      });
      const misfit =
        rows.length === 0 && !options.allowEmpty
          ? emptiness()
          : fields.misfit(items, fetchedAt, baseUrl);
      return { items, baseUrl, misfit };
    },
  };
}

function shortEnough(delivered: unknown): { value: unknown; length: number } {
  const length = JSON.stringify(delivered)?.length ?? 0;
  return length <= MAX_DELIVERED_LENGTH
    ? { value: delivered, length }
    : { value: { omitted: `${length} characters` }, length: 0 };
}
