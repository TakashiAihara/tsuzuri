/**
 * The excerpt of an article shown with a search result.
 *
 * Follows the same rules as the search itself (search_key() in
 * 0011_search_bigrams.sql): compared in NFKC and lower case, a run of letters
 * or of digits matches as a whole word, everything else matches anywhere.
 */

/** Runs that match as whole words. The same ranges as search_key(). */
const LETTER = "a-z\u00df-\u00f6\u00f8-\u02af\u0300-\u052f\u1e00-\u1fff";
const RUN = new RegExp(`[${LETTER}]+|[0-9]+|\\s+|[^${LETTER}0-9\\s]+`, "gu");

/**
 * What NFKC may merge into the character before it: marks, the later parts of a
 * Korean syllable, and what it first turns into one of these, which is the
 * voicing marks of ｶﾞ and Korean letters written one by one.
 */
const MERGED =
  "\\p{M}\u1160-\u11ff\ud7b0-\ud7ff\u0e33\u0eb3\uff9e\uff9f" +
  "\u3133\u3135\u3136\u313a-\u313f\u314f-\u3164\u3167-\u316d\u316f\u3170\u3182\u3183\u3187-\u318e" +
  "\uffa0\uffa3\uffa5\uffa6\uffaa-\uffaf\uffc2-\uffc7\uffca-\uffcf\uffd2-\uffd7\uffda-\uffdc";
/** A character with everything that may be merged into it. */
const CLUSTER = new RegExp(`[\\s\\S][${MERGED}]*`, "gu");

/** As far as search_key() reads. */
const SEARCHED = 100_000;

const LENGTH = 120;
/** Characters shown before the first match. */
const LEAD = 30;

export type SnippetOptions = {
  /** The last word of a term may go on, as in the search's second attempt. */
  prefix?: boolean;
};

/**
 * Cut an excerpt around the first match and wrap what matched in
 * `<span class="keyword">`. The rest is escaped, so the result is HTML.
 * Null when no term occurs in the text.
 */
export function searchSnippet(
  whole: string,
  terms: readonly string[],
  options: SnippetOptions = {},
): string | null {
  const text = firstCharacters(whole, SEARCHED);
  const pattern = termsPattern(terms, options.prefix ?? false);
  if (!pattern) return null;

  const { folded, origin } = fold(text);
  const matches: { start: number; end: number }[] = [];
  let from = 0;
  let to = 0;
  for (const match of folded.matchAll(pattern)) {
    const start = origin[match.index] as number;
    // One character can fold into several (㍿). It is marked whole when only some
    // of them match, so the end goes on to where the next one begins.
    let after = match.index + match[0].length;
    while (after < folded.length && origin[after] === origin[after - 1]) after += 1;
    const end = origin[after] as number;
    if (matches.length === 0) {
      from = boundary(text, Math.max(0, start - LEAD));
      to = boundary(text, Math.max(end, from + LENGTH));
    }
    if (end > to) break;
    // Two matches can share such a character.
    if (start >= (matches.at(-1)?.end ?? 0)) matches.push({ start, end });
  }
  if (matches.length === 0) return null;

  let html = "";
  let at = from;
  for (const { start, end } of matches) {
    html += `${escapeHtml(text.slice(at, start))}<span class="keyword">${escapeHtml(text.slice(start, end))}</span>`;
    at = end;
  }
  return html + escapeHtml(text.slice(at, to));
}

/** The folded text, and for each of its positions the one it came from. */
function fold(text: string): { folded: string; origin: number[] } {
  let folded = "";
  const origin: number[] = [];
  for (const match of text.matchAll(CLUSTER)) {
    const piece = foldCase(match[0]);
    for (let i = 0; i < piece.length; i++) origin.push(match.index);
    folded += piece;
  }
  origin.push(text.length);
  return { folded, origin };
}

function foldCase(text: string): string {
  // Lower case knows two forms of sigma, by where in a word it stands, and makes
  // two characters of İ, where the search's makes one. U+001F is the search's own
  // mark, and a space when it is in a text.
  return text
    .replaceAll("\x1f", " ")
    .normalize("NFKC")
    .replaceAll("İ", "i")
    .toLowerCase()
    .replaceAll("ς", "σ");
}

function termsPattern(terms: readonly string[], prefix: boolean): RegExp | null {
  const alternatives = terms
    .map((term) => termPattern(foldCase(term).trim(), prefix))
    .filter((source) => source !== "")
    // Alternation takes the first that matches; the longest is what was meant.
    .sort((a, b) => b.length - a.length);
  return alternatives.length > 0 ? new RegExp(alternatives.join("|"), "gu") : null;
}

function termPattern(term: string, prefix: boolean): string {
  const runs = term.match(RUN) ?? [];
  return runs
    .map((run, i) => {
      if (/^\s/u.test(run)) return "\\s*";
      const literal = run.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
      const kind = new RegExp(`^[${LETTER}]`, "u").test(run)
        ? LETTER
        : /^[0-9]/.test(run)
          ? "0-9"
          : null;
      if (!kind) return literal;
      const open = prefix && i === runs.length - 1;
      // Spaces beside a word do not count, on either side.
      return `${i > 0 ? "\\s*" : ""}(?<![${kind}])${literal}${open ? "" : `(?![${kind}])`}${i < runs.length - 1 ? "\\s*" : ""}`;
    })
    .join("");
}

/** Characters as PostgreSQL counts them, which for an emoji is one and not two. */
function firstCharacters(text: string, count: number): string {
  if (text.length <= count) return text;
  let end = 0;
  for (let i = 0; i < count && end < text.length; i++) {
    end += (text.codePointAt(end) as number) > 0xffff ? 2 : 1;
  }
  return text.slice(0, end);
}

/** Not between the halves of a surrogate pair. */
function boundary(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : Math.min(index, text.length);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
