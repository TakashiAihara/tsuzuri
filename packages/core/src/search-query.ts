/**
 * Turning what someone typed into the terms to look for.
 *
 * Terms are joined with OR. Requiring all of them would leave a natural-language
 * question -- which is exactly how an agent phrases a search -- without results
 * once it has more than a couple of words. The precision that AND would have
 * given comes back through ranking: an article with three of the query's terms
 * counts more occurrences than one with a single term, so it sorts higher
 * without anything being excluded.
 */

/**
 * Cap on terms taken from one query.
 *
 * A pasted paragraph would otherwise become a hundred-clause OR that matches
 * most of the corpus, which is slow and useless in the same breath.
 */
export const MAX_SEARCH_TERMS = 32;

/**
 * Split a query into the terms that will be OR'd together.
 *
 * Splitting on whitespace only. CJK gets no special treatment on purpose:
 * `機械学習の論文` stays one term and is looked for as it stands, which is the
 * behaviour a Japanese substring query wants.
 *
 * The result is literal text. Folding it to the form articles are compared in
 * is the database's work, search_key(), so that both sides get the same.
 */
export function searchTerms(input: string): string[] {
  return capMarks(input)
    .trim()
    .split(/\s+/)
    .filter((term) => term.length > 0)
    .slice(0, MAX_SEARCH_TERMS);
}

/**
 * Leave at most 30 combining marks on a character.
 *
 * No writing has more, but a page can: putting them in order, which comparing
 * texts begins with, takes time by the square of how many there are. 40,000 on
 * one character kept PostgreSQL busy for seven seconds.
 *
 * The four characters named here are no marks yet: NFKC, which search_key()
 * applies, makes them begin with one.
 */
export function capMarks(text: string): string {
  return text.replace(
    /([\p{M}\u0E33\u0EB3\uFF9E\uFF9F]{30})[\p{M}\u0E33\u0EB3\uFF9E\uFF9F]+/gu,
    "$1",
  );
}

/**
 * Reciprocal Rank Fusion constant.
 *
 * 60 is the value from the original paper and the de facto default. It sets how
 * quickly a result's contribution decays with rank: large enough that the
 * difference between rank 1 and rank 2 does not dominate, small enough that
 * rank 200 contributes almost nothing.
 */
export const RRF_K = 60;

/**
 * Fuse two ranked lists.
 *
 * Exported and pure so the arithmetic can be tested without a database, even
 * though the query does this in SQL. The two must agree, and a test that pins
 * the intended behaviour is worth more than a comment claiming it.
 *
 * By rank rather than by score, which is the whole point of RRF here:
 * term counts and pgvector's cosine distances are not on comparable
 * scales, and no amount of normalisation would make them so.
 */
export function reciprocalRankFusion(
  ranks: ReadonlyArray<number | null>,
  k: number = RRF_K,
): number {
  return ranks.reduce<number>((total, rank) => total + (rank === null ? 0 : 1 / (k + rank)), 0);
}
