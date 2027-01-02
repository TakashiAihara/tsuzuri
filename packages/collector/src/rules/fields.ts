import {
  canonicalUrl,
  type FieldRule,
  type FieldRules,
  ITEM_FIELDS,
  type ItemField,
  type RawItem,
  tryParseFeedDate,
} from "@tsuzuri/core";

import { compileReplacement } from "./replace.ts";

/** Something in a rule that cannot work, in words for the person who wrote it. */
export class RuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleError";
  }
}

/** Finds the value of a field in a row, or nothing. */
export type Select<Row> = (row: Row, field: ItemField) => string | null;

/**
 * What selectors are written in. Which it is depends on how the content was
 * split into rows; the rules of the fields work the same with each.
 *
 * Throws a RuleError for a selector it cannot read.
 */
export type SelectorLanguage<Row> = (selector: string, field: ItemField) => Select<Row>;

export type CompiledFields<Row> = {
  /** `item` with the fields the rules name filled from the row, the rest as it is. */
  fill: (row: Row, item: RawItem, fetchedAt: Date) => RawItem;
  /**
   * Why the filled items show that the rules no longer fit, or null.
   *
   * An item is stored once and keeps its first content, so a batch without
   * titles or dates is worse than a fetch that failed: it cannot be put right
   * later. A field may be missing in some rows, never in all of them.
   */
  misfit: (items: RawItem[], fetchedAt: Date, baseUrl: string) => string | null;
};

const KEYS = {
  url: "url",
  title: "title",
  author: "author",
  publishedAt: "publishedAtRaw",
  image: "imageUrl",
  summary: "summary",
  content: "contentHtml",
} as const satisfies Record<ItemField, keyof RawItem>;

/** Fields a list is of no use without, once a rule claims to know where they are. */
const NEEDED: readonly ItemField[] = ["url", "title", "publishedAt"];

export function compileFields<Row>(
  rules: FieldRules,
  language: SelectorLanguage<Row>,
): CompiledFields<Row> {
  const compiled = ITEM_FIELDS.flatMap((field) => {
    const rule: FieldRule | undefined = rules[field];
    if (rule === undefined) return [];
    try {
      return [{ field, rule, read: compileValue(field, rule, language) }];
    } catch (error) {
      if (error instanceof RuleError) throw new RuleError(`fields.${field}: ${error.message}`);
      throw error;
    }
  });

  return {
    fill(row, item, fetchedAt) {
      const filled: Record<keyof RawItem, string | null> = { ...item };
      for (const { field, rule, read } of compiled) {
        const value = read(row, item);
        // Written out in full, so that the zone the rule knows is not lost on
        // the way. What cannot be read is passed on as it is, for `misfit`.
        const date =
          field === "publishedAt" && value !== null ? readDate(value, rule, fetchedAt) : null;
        // An item without a URL is dropped further on; see normalizeItem.
        filled[KEYS[field]] = date?.toISOString() ?? value ?? (field === "url" ? "" : null);
      }
      return filled as RawItem;
    },

    misfit(items, fetchedAt, baseUrl) {
      if (items.length === 0) return null;
      for (const { field, rule } of compiled) {
        if (!NEEDED.includes(field)) continue;
        const values = items.flatMap((item) => item[KEYS[field]] || []);
        const example = values[0];
        const where = `fields.${field}${rule.from === undefined ? "" : ` (${[rule.from].flat().join(", ")})`}`;
        if (example === undefined) {
          return `${where} found nothing in any of ${items.length} rows`;
        }
        // What is after the "#" is not part of an article's identity, so a page
        // whose rows only link into itself would be stored as one article.
        const identities = () => new Set(values.map((value) => identityOf(value, baseUrl)));
        if (field === "url" && values.length > 1 && identities().size === 1) {
          return `${where} found the same page in all ${values.length} rows, "${example.slice(0, 80)}"`;
        }
        if (field === "publishedAt" && values.every((v) => !readDate(v, rule, fetchedAt))) {
          const found = tryParseFeedDate(example, {
            maxFutureMs: Infinity,
            minInstant: new Date(0),
          })
            ? "only dates too far from now to be believed"
            : "no date that can be read";
          return `${where} found ${found}, for example "${example.slice(0, 80)}"`;
        }
      }
      return null;
    },
  };
}

/** The URL as far as it tells articles apart. */
function identityOf(url: string, baseUrl: string): string {
  return URL.canParse(url, baseUrl) ? (canonicalUrl(new URL(url, baseUrl).href) ?? url) : url;
}

function readDate(value: string, rule: FieldRule, now: Date): Date | null {
  return tryParseFeedDate(value, {
    now,
    ...(rule.timezone === undefined ? {} : { timeZone: rule.timezone }),
  });
}

/** Longer than any article; `with: "$&$&"` doubles a text at every step. */
const MAX_LENGTH = 5_000_000;

function compileValue<Row>(
  field: ItemField,
  rule: FieldRule,
  language: SelectorLanguage<Row>,
): (row: Row, item: RawItem) => string | null {
  const read = compileOrigin(field, rule, language);
  const replacements = (rule.replace ?? []).map(({ pattern, with: replacement }) =>
    compileReplacement(pattern, replacement, MAX_LENGTH),
  );
  return (row, item) => {
    let value = tidy(field, read(row, item));
    for (const replace of replacements) {
      if (value === null) break;
      const replaced = replace(value);
      if (replaced === null) {
        throw new RuleError(
          `fields.${field}: replace made it longer than ${MAX_LENGTH} characters`,
        );
      }
      value = tidy(field, replaced);
    }
    return value;
  };
}

function compileOrigin<Row>(
  field: ItemField,
  rule: FieldRule,
  language: SelectorLanguage<Row>,
): (row: Row, item: RawItem) => string | null {
  if (rule.template !== undefined) {
    const isAddress = field === "url" || field === "image";
    // What goes into an address is not one: `?v={h2}` means what the h2 says.
    const inside: ItemField = isAddress ? "title" : field;
    const parts = parseTemplate(rule.template).map((part) =>
      typeof part === "string" ? part : language(part.selector, inside),
    );
    return (row) => {
      let written = "";
      for (const part of parts) {
        const value = typeof part === "string" ? part : tidy(field, part(row, inside));
        // Half a URL is worse than none.
        if (value === null) return null;
        written += isAddress && typeof part !== "string" ? forAddress(value, written) : value;
        // A template can name the same long text many times.
        if (written.length > MAX_LENGTH) {
          throw new RuleError(
            `fields.${field}: template made it longer than ${MAX_LENGTH} characters`,
          );
        }
      }
      return written;
    };
  }
  if (rule.from !== undefined) {
    const selects = [rule.from].flat().map((selector) => language(selector, field));
    return (row) => {
      for (const select of selects) {
        const value = tidy(field, select(row, field));
        if (value !== null) return value;
      }
      return null;
    };
  }
  return (_row, item) => item[KEYS[field]];
}

/**
 * A value as it goes into an address after `before`. As it is, "C# 13" and
 * "C# 14" would both end at the "#", and be the same article.
 */
function forAddress(written: string, before: string): string {
  // Half an emoji, as in a title cut to a length, cannot be written in one.
  const value = written.toWellFormed();
  if (before.includes("?")) return encodeURIComponent(value);
  // An address itself, or the path of one.
  if (before === "" || value.startsWith("/")) return value;
  // No address has a space in it, so this is a name: "What? Now".
  if (value.includes(" ")) return encodeURIComponent(value);
  return value
    .replace(/%(?![\da-f]{2})/gi, "%25")
    .replaceAll("#", "%23")
    .replace(/\?$/, "%3F");
}

/**
 * White space in markup says nothing, and a pattern should not have to allow
 * for it: `^NEW ` has to match a title that starts on a line of its own.
 */
function tidy(field: ItemField, value: string | null): string | null {
  if (value === null) return null;
  return (field === "content" ? value : value.replace(/\s+/g, " ")).trim() || null;
}

/** `https://e.com/{id}` as its text and its selectors, in order. */
export function parseTemplate(template: string): (string | { selector: string })[] {
  const parts: (string | { selector: string })[] = [];
  let text = "";
  for (let at = 0; at < template.length; at += 1) {
    const char = template[at] as string;
    if ((char === "{" || char === "}") && template[at + 1] === char) {
      text += char;
      at += 1;
    } else if (char === "}") {
      throw new RuleError(`the template has a "}" without a "{"; write "}}" for the character`);
    } else if (char === "{") {
      const end = template.indexOf("}", at);
      const selector = end < 0 ? "" : template.slice(at + 1, end).trim();
      if (!selector) throw new RuleError('the template has a "{" without a selector and a "}"');
      if (text) parts.push(text);
      text = "";
      parts.push({ selector });
      at = end;
    } else {
      text += char;
    }
  }
  if (text) parts.push(text);
  return parts;
}
