import { type FetchedItem, type FieldRules, type RawItem, rawItemSchema } from "@tsuzuri/core";

import type { ReadableDocument } from "../read-apart.ts";
import { compileFields, type SelectorLanguage } from "./fields.ts";

/** What a document was split into, with the fields of each row filled in. */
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
  read: (document: ReadableDocument, fetchedAt: Date) => RowItems;
};

/** A document split into rows, by whatever way its format has. */
export type SplitDocument<Row> = {
  rows: Row[];
  baseUrl: string;
  /** What to say when there are no rows. */
  emptiness: () => string;
};

const EMPTY_ITEM: RawItem = rawItemSchema.parse({ url: "" });

/**
 * Longest record of what a row was. A rule can take half a page for a row, and
 * that would be stored with every article made of it.
 */
const MAX_DELIVERED_LENGTH = 100_000;

export function compileRowReader<Row>(options: {
  accept: string;
  allowEmpty: boolean;
  fields: FieldRules;
  language: SelectorLanguage<Row>;
  split: (document: ReadableDocument) => SplitDocument<Row>;
  /** The row as it was, for the record. */
  deliver: (row: Row) => unknown;
}): RowReader {
  const fields = compileFields(options.fields, options.language);
  return {
    accept: options.accept,
    read(document, fetchedAt) {
      const { rows, baseUrl, emptiness } = options.split(document);
      const items = rows.map((row) => ({
        ...fields.fill(row, EMPTY_ITEM, fetchedAt),
        delivered: shortEnough(options.deliver(row)),
      }));
      const misfit =
        rows.length === 0 && !options.allowEmpty
          ? emptiness()
          : fields.misfit(items, fetchedAt, baseUrl);
      return { items, baseUrl, misfit };
    },
  };
}

function shortEnough(delivered: unknown): unknown {
  const length = JSON.stringify(delivered)?.length ?? 0;
  return length <= MAX_DELIVERED_LENGTH ? delivered : { omitted: `${length} characters` };
}
