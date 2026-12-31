import type { FieldRules, PageRule } from "@tsuzuri/core";

import { decodeJson } from "../decode.ts";
import { textFromMarkup } from "../html.ts";
import { RuleError, type SelectorLanguage } from "./fields.ts";
import { compileJsonPath, compileListPath, parseJson } from "./json-path.ts";
import { compileRowReader, type RowReader } from "./rows.ts";

type JsonRows = Extract<PageRule["rows"], { type: "json" }>;

const selectors: SelectorLanguage<unknown> = (selector) => {
  if (/^\$(?=[.[]|$)/.test(selector)) {
    const own = selector.slice(1).replace(/^\./, "") || "@";
    throw new RuleError(
      `"${selector}" starts from the top of the document, not from the row; write "${own}"`,
    );
  }
  const find = compileJsonPath(selector);
  return (row, field) => {
    for (const found of find(row)) {
      const value = asText(found);
      if (value?.trim()) return textFromMarkup(value, field);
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
  const list = compileListPath(rule.each);
  return compileRowReader<unknown>({
    accept: "application/json, */*;q=0.8",
    allowEmpty: rule.allowEmpty ?? false,
    fields,
    language: selectors,
    split({ body, contentType, url }) {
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
      if (rows.length === 1 && Array.isArray(rows[0]) && !rule.each.trimEnd().endsWith("*]")) {
        throw new RuleError(
          `rows.each (${rule.each}) is a list; write ${rule.each}[*] for its rows`,
        );
      }
      const emptiness = () => `rows.each (${rule.each}) found nothing in ${outline(document)}`;
      // An error in JSON has no list at all. `allowEmpty` is about an empty one.
      if (!list(document).some((value) => typeof value === "object" && value !== null)) {
        throw new RuleError(emptiness());
      }
      return { rows, baseUrl: url, emptiness };
    },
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
  return `an object with ${named}${keys.length > 10 ? ", …" : ""}`;
}
