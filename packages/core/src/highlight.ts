/**
 * The excerpt of an article shown with a search result.
 *
 * Follows the same rules as the search itself (search_key() in
 * 0011_search_bigrams.sql): compared in NFKC and lower case, a run of letters
 * or of digits matches as a whole word, everything else matches anywhere.
 */

/** What stands on both sides of a word in a key. */
const MARK = "\x1f";
/** The same ranges as in search_key(). */
const LETTER = "a-z\u00df-\u00f6\u00f8-\u02af\u0300-\u052f\u1e00-\u1fff";
/** Runs that match as whole words. */
const WORDS = new RegExp(`[${LETTER}]+|[0-9]+`, "gu");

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
/** Of a first match that is itself longer than an excerpt. */
const LONGEST = 300;

export type SnippetOptions = {
  /** Of the terms, those whose last word may go on, as in the search's second attempt. */
  unfinished?: readonly string[];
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
  const searched = searchKey(text);
  const wanted = terms
    .map((term) => {
      const { key } = searchKey(firstCharacters(term, SEARCHED));
      return options.unfinished?.includes(term) ? key.slice(0, lastOf(key) + 1) : key;
    })
    .filter((key) => key.replaceAll(MARK, "").trim() !== "");

  // Of two that begin at the same place the longer one, whichever was asked for
  // first.
  const inOrder = (a: Range, b: Range) => a.start - b.start || b.end - a.end;
  const [first] = wanted
    .flatMap((key) => occurrences(searched, key).next().value ?? [])
    .sort(inOrder);
  if (!first) return null;
  const from = wholeCharacter(text, Math.max(0, first.start - LEAD)).start;
  const to = wholeCharacter(
    text,
    Math.max(Math.min(first.end, first.start + LONGEST), from + LENGTH),
  ).end;

  const matches: Range[] = [];
  for (const key of wanted) {
    for (const match of occurrences(searched, key)) {
      if (match.start >= to) break;
      matches.push(match);
    }
  }
  matches.sort(inOrder);

  let html = "";
  let at = from;
  for (let i = 0; i < matches.length; ) {
    const match = matches[i++] as Range;
    const { start } = match;
    // Cut short by the end of the excerpt, it would not be the term any more.
    // Only a first match too long to show is, or there would be nothing to see.
    if (match.end > to && start > first.start) continue;
    let end = Math.min(match.end, to);
    // Two terms can share some of the text, or all of it.
    for (; i < matches.length && (matches[i] as Range).start < end; i++) {
      const next = (matches[i] as Range).end;
      if (next <= to) end = Math.max(end, next);
    }
    html += `${escapeHtml(text.slice(at, start))}<span class="keyword">${escapeHtml(text.slice(start, end))}</span>`;
    at = end;
  }
  return html + escapeHtml(text.slice(at, to));
}

/** From where to where in the text. */
type Range = { start: number; end: number };

/** What the search compares, and for each of its characters where it came from. */
type SearchKey = { key: string; origin: Range[] };

/** The same as search_key() in 0011_search_bigrams.sql. */
function searchKey(text: string): SearchKey {
  let folded = "";
  const from: Range[] = [];
  // A text has few different characters, and folding one takes long.
  const pieces = new Map<string, string>();
  for (const match of text.matchAll(CLUSTER)) {
    const piece = pieces.get(match[0]) ?? foldCase(match[0]);
    pieces.set(match[0], piece);
    const range = { start: match.index, end: match.index + match[0].length };
    for (let i = 0; i < piece.length; i++) from.push(range);
    folded += piece;
  }

  let key = "";
  const origin: Range[] = [];
  const add = (start: number, end: number) => {
    key += folded.slice(start, end);
    for (let i = start; i < end; i++) origin.push(from[i] as Range);
  };
  const mark = (at: number) => {
    key += MARK;
    origin.push(from[at] as Range);
  };
  let at = 0;
  for (const word of folded.matchAll(WORDS)) {
    const end = word.index + word[0].length;
    // One space goes on each side of a word, also when there are more.
    if (at > 0 && at < word.index && folded[at] === " ") at += 1;
    add(at, word.index > at && folded[word.index - 1] === " " ? word.index - 1 : word.index);
    mark(word.index);
    add(word.index, end);
    mark(end - 1);
    at = end;
  }
  if (at > 0 && folded[at] === " ") at += 1;
  add(at, folded.length);
  return { key, origin };
}

/** Where a term is in the text, in order. The marks at its ends are not part of it. */
function* occurrences({ key, origin }: SearchKey, term: string): Generator<Range> {
  const last = lastOf(term);
  let first = 0;
  while (term[first] === MARK) first += 1;
  for (let at = key.indexOf(term); at >= 0; at = key.indexOf(term, at + term.length)) {
    yield {
      start: (origin[at + first] as Range).start,
      end: (origin[at + last] as Range).end,
    };
  }
}

/** Where the last character that is not a mark stands. */
function lastOf(key: string): number {
  let at = key.length - 1;
  while (key[at] === MARK) at -= 1;
  return at;
}

function foldCase(text: string): string {
  // Lower case knows two forms of sigma, by where in a word it stands, and makes
  // two characters of İ, where the search's makes one. U+001F is the search's own
  // mark, and a space when it is in a text.
  return text
    .replaceAll(MARK, " ")
    .normalize("NFKC")
    .replaceAll("İ", "i")
    .toLowerCase()
    .replaceAll("ς", "σ");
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

const CHARACTERS = new Intl.Segmenter();
/** More than a character has to either side, with the 30 marks that are left on one. */
const NEARBY = 64;

/**
 * The character as people see it that an index is inside of, such as an emoji or
 * a letter with its accents. Nothing when the index is between two.
 */
function wholeCharacter(text: string, index: number): Range {
  if (index >= text.length) return { start: text.length, end: text.length };
  const from = Math.max(0, index - NEARBY);
  const around = CHARACTERS.segment(text.slice(from, index + NEARBY)).containing(index - from);
  const start = from + (around?.index ?? NEARBY);
  return { start, end: start === index ? index : start + (around?.segment.length ?? 0) };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
