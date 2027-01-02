import type { FieldRules, PageRule } from "@tsuzuri/core";

import { decodeJson } from "../decode.ts";
import { textFromMarkup } from "../html.ts";
import { RuleError, type SelectorLanguage } from "./fields.ts";
import { compileIsGone, compileJsonPath, parseJson, takesEach } from "./json-path.ts";
import { compileRowReader, type RowReader, splitEach } from "./rows.ts";

type JsonRows = Extract<PageRule["rows"], { type: "json" }>;

/** Paths into a row that is a value of JSON, or can pass for one. */
export const pathSelectors: SelectorLanguage<unknown> = (selector) => {
  // `$..a` goes on to be refused for its "..".
  if (/^\$(?=\.(?!\.)|\[|$)/.test(selector)) {
    const own = selector.slice(1).replace(/^\./, "") || "@";
    throw new RuleError(
      `"${selector}" starts from the top of the document, not from the row; write "${own}"`,
    );
  }
  const find = compileJsonPath(selector);
  return (row, field) => {
    for (const found of find(row)) {
      const value = textFromMarkup(asText(found) ?? "", field);
      // `&nbsp;` is no more of an answer than nothing.
      if (value.trim()) return value;
    }
    return null;
  };
};

/** Objects and lists are places to look in, not values. */
function asText(value: unknown): string | null {
  if (typeof value === "string") return value;
  return typeof value === "number" || typeof value === "boolean" ? String(value) : null;
}

export function compileJsonRows(rule: JsonRows, fields: FieldRules): RowReader {
  const each = compileJsonPath(rule.each);
  const isGone = compileIsGone(rule.each);
  return compileRowReader<unknown>({
    accept: "application/json, */*;q=0.8",
    allowEmpty: rule.allowEmpty ?? false,
    fields,
    language: pathSelectors,
    split: splitEach(({ body, contentType, url }) => {
      const text = decodeJson(body, contentType);
      let document: unknown;
      try {
        document = parseJson(text);
      } catch {
        throw new RuleError(`the answer is not JSON; it starts with "${text.trim().slice(0, 40)}"`);
      }
      const rows = each(document);
      // One row that is a list is the list itself: no way of writing articles
      // down looks like that, and a forgotten [*] does.
      if (rows.length === 1 && Array.isArray(rows[0]) && !takesEach(rule.each)) {
        throw new RuleError(
          `rows.each (${rule.each}) is a list; write ${rule.each}[*] for its rows`,
        );
      }
      const emptiness = () => `rows.each (${rule.each}) found nothing in ${outline(document)}`;
      // An error in JSON has no list at all. `allowEmpty` is about an empty one.
      if (isGone(document)) throw new RuleError(emptiness());
      return { rows, baseUrl: url, emptiness };
    }),
    deliver: (row) => row,
  });
}

/** What a document has at its top, for whoever has to find out what changed. */
function outline(document: unknown): string {
  if (Array.isArray(document)) return `a list of ${document.length}`;
  if (typeof document !== "object" || document === null) return "a single value";
  const keys = Object.keys(document);
  if (keys.length === 0) return "an empty object";
  const named = keys.slice(0, 10).join(", ");
  const all = keys.length <= 10 && named.length <= 200;
  return `an object with ${named.slice(0, 200)}${all ? "" : ", …"}`;
}
