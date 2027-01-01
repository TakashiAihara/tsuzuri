-- Full-text search on what PostgreSQL itself has, in place of PGroonga.
--
-- PGroonga is not offered by most managed PostgreSQL, and its index took more
-- room than the articles. What it did for this project is cut Japanese, which
-- has no spaces, into pairs of characters. These functions do the same.
--
-- An article is found in two steps. The index knows which grams an article
-- contains, not where, so it only names candidates. The search then looks for
-- the term itself in each candidate's key, and counts it. See search.ts.

-- The form text is compared in.
--
-- NFKC and lower case, so that ﾊﾝｶｸ finds ハンカク and RUST finds Rust. Runs of
-- letters and runs of digits are words and get a mark (U+001F) on both sides:
-- searching for `ai` is then searching for ␟ai␟, which is not in `said`.
-- Scripts written without spaces get no marks and match anywhere. A space next
-- to a mark says nothing more and goes, so `iPhone15` finds `iPhone 15`.
--
-- Letters are Latin, Greek and Cyrillic, with the accents that are characters of
-- their own after NFKC (U+0300 to U+036F). Without ÷ (U+00F7), which stands
-- among them. highlight.ts has the same ranges. Greek writes a last sigma
-- differently, and in capitals not, so it is made the same.
--
-- Only the first 100,000 characters, so that the work for one article has a
-- bound. What comes after them is not found.
CREATE FUNCTION search_key(input text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT replace(replace(
    regexp_replace(
      replace(lower(
        -- Asking first is four times cheaper than normalizing, and nearly all
        -- text is normalized already.
        CASE WHEN left(input, 100000) IS NFKC NORMALIZED
          THEN replace(left(input, 100000), E'\x1f', ' ')
          ELSE normalize(replace(left(input, 100000), E'\x1f', ' '), NFKC)
        END
      ), 'ς', 'σ'),
      E'([a-z\\u00df-\\u00f6\\u00f8-\\u02af\\u0300-\\u052f\\u1e00-\\u1fff]+|[0-9]+)', E'\x1f\\1\x1f', 'g'
    ),
    E' \x1f', E'\x1f'), E'\x1f ', E'\x1f')
$$;

-- The grams of a key: each word whole, and every pair of neighbouring
-- characters between the words. The last character before a word, a space or
-- the end stands alone, so every character starts a gram and a single one can
-- be found by prefix.
--
-- A tsvector holds at most 1 MB and refuses more, which would keep the article
-- from being stored at all. 100,000 characters stay below that whatever they
-- are, because each begins one gram of at most 8 bytes; the cut is made again here because a key can be longer than its text.
-- Words are cut at 64 characters for the same reason: a lexeme has a limit too.
CREATE FUNCTION search_vector(key text) RETURNS tsvector
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE
  body text := left(key, 100000);
BEGIN
  RETURN array_to_tsvector(ARRAY(
    SELECT DISTINCT gram
    FROM (
      SELECT left(piece, 64) AS gram
      FROM string_to_table(body, E'\x1f') WITH ORDINALITY AS pieces (piece, n)
      WHERE n % 2 = 0 AND piece <> ''
      UNION ALL
      SELECT CASE WHEN following IS NULL OR following IN (E'\x1f', ' ') THEN c ELSE c || following END
      FROM (
        SELECT c, lead(c) OVER () AS following
        FROM string_to_table(regexp_replace(body, E'\x1f[^\x1f]*\x1f', E'\x1f', 'g'), NULL) AS chars (c)
      ) neighbours
      WHERE c NOT IN (E'\x1f', ' ')
    ) grams
  ));
END
$$;

-- The candidates for any of several terms, each given as a key.
--
-- A key that does not end in a mark ends inside a word, and that word is looked
-- up by prefix. NULL when no term has anything to look up.
CREATE FUNCTION search_query(keys text[]) RETURNS tsquery
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE
  term text;
  pieces text[];
  part text;
  lexemes text[];
  terms text[] := '{}';
BEGIN
  FOREACH term IN ARRAY keys LOOP
    pieces := string_to_array(term, E'\x1f');
    lexemes := '{}';
    FOR n IN 1 .. coalesce(cardinality(pieces), 0) LOOP
      IF n % 2 = 0 THEN
        IF pieces[n] <> '' THEN
          lexemes := lexemes || (search_lexeme(left(pieces[n], 64))
            || CASE WHEN n = cardinality(pieces) THEN ':*' ELSE '' END);
        END IF;
      ELSE
        FOREACH part IN ARRAY string_to_array(pieces[n], ' ') LOOP
          IF length(part) = 1 THEN
            lexemes := lexemes || (search_lexeme(part) || ':*');
          END IF;
          FOR i IN 1 .. length(part) - 1 LOOP
            lexemes := lexemes || search_lexeme(substr(part, i, 2));
          END LOOP;
        END LOOP;
      END IF;
    END LOOP;
    IF cardinality(lexemes) > 0 THEN
      terms := terms || ('(' || array_to_string(lexemes, ' & ') || ')');
    END IF;
  END LOOP;
  RETURN CASE WHEN cardinality(terms) > 0 THEN array_to_string(terms, ' | ')::tsquery END;
END
$$;

-- A gram as tsquery takes it literally.
CREATE FUNCTION search_lexeme(gram text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT '''' || replace(replace(gram, '\', '\\'), '''', '''''') || ''''
$$;

-- Articles from before the loader did this (capMarks() in search-query.ts): at
-- most 30 combining marks on a character. Putting a pile of them in order, which
-- NFKC begins with, takes time by the square of how many there are, and one such
-- article would hold up the index below for minutes. PostgreSQL has no name for
-- marks in a pattern, so these are the blocks that hold little else.
DO $$
DECLARE
  marks text := '[\u0300-\u036f\u0483-\u0489\u0591-\u05c7\u064b-\u065f\u0e31-\u0e3a\u0e47-\u0e4e'
    '\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20f0\u3099\u309a\ufe00-\ufe0f\ufe20-\ufe2f\uff9e\uff9f]';
BEGIN
  UPDATE items
  SET search_text = regexp_replace(search_text, '(' || marks || '{30})' || marks || '+', '\1', 'g')
  WHERE search_text ~ (marks || '{31}');
END
$$;

CREATE INDEX items_search_grams ON items USING gin (search_vector(search_key(search_text)));

-- Only the index. The extension is left to whoever runs the database: PGroonga
-- removes the files of a dropped index itself, in a later VACUUM, and cannot
-- once it is gone.
DROP INDEX IF EXISTS items_search_text_pgroonga;
