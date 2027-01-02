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
-- Lower case is that of a collation every PostgreSQL has since 17. With the one
-- of the database it could be that of ASCII only, and the index would depend on
-- the C library.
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
        END COLLATE pg_c_utf8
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
-- are, because each begins one gram of at most 8 bytes. Their key is up to three
-- times as long with its marks. Only the few characters that NFKC writes out as
-- many can make it longer, and those give few different grams; the cut is there
-- for the time they would take.
-- Words are cut at 64 characters for the same reason: a lexeme has a limit too.
CREATE FUNCTION search_vector(key text) RETURNS tsvector
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE
  body text := left(key, 300000);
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
        SELECT c, lead(c) OVER (ORDER BY n) AS following
        FROM string_to_table(regexp_replace(body, E'\x1f[^\x1f]*\x1f', E'\x1f', 'g'), NULL)
          WITH ORDINALITY AS chars (c, n)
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
--
-- The first 64 or so grams of a term name few enough candidates, and the whole
-- term is looked for in those. More would only cost time, and a pasted page
-- would make a query that tsquery refuses.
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
      EXIT WHEN cardinality(lexemes) >= 64;
      IF n % 2 = 0 THEN
        IF pieces[n] <> '' THEN
          lexemes := lexemes || (search_lexeme(left(pieces[n], 64))
            || CASE WHEN n = cardinality(pieces) THEN ':*' ELSE '' END);
        END IF;
      ELSE
        FOREACH part IN ARRAY string_to_array(pieces[n], ' ') LOOP
          EXIT WHEN cardinality(lexemes) >= 64;
          IF length(part) = 1 THEN
            lexemes := lexemes || (search_lexeme(part) || ':*');
          END IF;
          FOR i IN 1 .. least(length(part) - 1, 64) LOOP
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
-- marks in a pattern, so these are the ones that get put in order: everything
-- with a combining class in Unicode 15.1, or that begins with one after NFKC.
DO $$
DECLARE
  marks text := '['
    '\u0300-\u034e\u0350-\u036f\u0483-\u0487\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7'
    '\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06dc\u06df-\u06e4\u06e7\u06e8\u06ea-\u06ed'
    '\u0711\u0730-\u074a\u07eb-\u07f3\u07fd\u0816-\u0819\u081b-\u0823\u0825-\u0827'
    '\u0829-\u082d\u0859-\u085b\u0898-\u089f\u08ca-\u08e1\u08e3-\u08ff\u093c\u094d'
    '\u0951-\u0954\u09bc\u09cd\u09fe\u0a3c\u0a4d\u0abc\u0acd\u0b3c\u0b4d\u0bcd\u0c3c'
    '\u0c4d-\u0c56\u0cbc\u0ccd\u0d3b\u0d3c\u0d4d\u0dca\u0e33\u0e38-\u0e3a\u0e48-\u0e4b\u0eb3'
    '\u0eb8-\u0eba\u0ec8-\u0ecb\u0f18\u0f19\u0f35\u0f37\u0f39\u0f71-\u0f75\u0f7a-\u0f7d'
    '\u0f80-\u0f84\u0f86\u0f87\u0fc6\u1037\u1039\u103a\u108d\u135d-\u135f\u1714\u1715\u1734'
    '\u17d2\u17dd\u18a9\u1939-\u193b\u1a17\u1a18\u1a60\u1a75-\u1a7f\u1ab0-\u1abd\u1abf-\u1ace'
    '\u1b34\u1b44\u1b6b-\u1b73\u1baa\u1bab\u1be6\u1bf2\u1bf3\u1c37\u1cd0-\u1cd2\u1cd4-\u1ce0'
    '\u1ce2-\u1ce8\u1ced\u1cf4\u1cf8\u1cf9\u1dc0-\u1dff\u20d0-\u20dc\u20e1\u20e5-\u20f0'
    '\u2cef-\u2cf1\u2d7f\u2de0-\u2dff\u302a-\u302f\u3099\u309a\ua66f\ua674-\ua67d\ua69e\ua69f'
    '\ua6f0\ua6f1\ua806\ua82c\ua8c4\ua8e0-\ua8f1\ua92b-\ua92d\ua953\ua9b3\ua9c0\uaab0'
    '\uaab2-\uaab4\uaab7\uaab8\uaabe\uaabf\uaac1\uaaf6\uabed\ufb1e\ufe20-\ufe2f\uff9e\uff9f'
    '\U000101fd\U000102e0\U00010376-\U0001037a\U00010a0d\U00010a0f\U00010a38-\U00010a3f'
    '\U00010ae5\U00010ae6\U00010d24-\U00010d27\U00010eab\U00010eac\U00010efd-\U00010eff'
    '\U00010f46-\U00010f50\U00010f82-\U00010f85\U00011046\U00011070\U0001107f'
    '\U000110b9\U000110ba\U00011100-\U00011102\U00011133\U00011134\U00011173\U000111c0'
    '\U000111ca\U00011235\U00011236\U000112e9\U000112ea\U0001133b\U0001133c\U0001134d'
    '\U00011366-\U00011374\U00011442\U00011446\U0001145e\U000114c2\U000114c3'
    '\U000115bf\U000115c0\U0001163f\U000116b6\U000116b7\U0001172b\U00011839\U0001183a'
    '\U0001193d\U0001193e\U00011943\U000119e0\U00011a34\U00011a47\U00011a99\U00011c3f'
    '\U00011d42\U00011d44\U00011d45\U00011d97\U00011f41\U00011f42\U00016af0-\U00016af4'
    '\U00016b30-\U00016b36\U00016ff0\U00016ff1\U0001bc9e\U0001d165-\U0001d169'
    '\U0001d16d-\U0001d172\U0001d17b-\U0001d182\U0001d185-\U0001d18b\U0001d1aa-\U0001d1ad'
    '\U0001d242-\U0001d244\U0001e000-\U0001e02a\U0001e08f\U0001e130-\U0001e136\U0001e2ae'
    '\U0001e2ec-\U0001e2ef\U0001e4ec-\U0001e4ef\U0001e8d0-\U0001e8d6\U0001e944-\U0001e94a'
    ']';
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
