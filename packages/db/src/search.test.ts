import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createDatabase } from "./client.ts";
import { ensureItemEmbeddings, insertEmbeddings } from "./embeddings.ts";
import { migrate } from "./migrate.ts";
import { DEFAULT_USER_ID } from "./schema.ts";
import { hybridSearch, itemIdsWithTerms, textScores } from "./search.ts";

/**
 * Ranking is the part of this feature most likely to be quietly wrong, so these
 * tests assert orderings and scores rather than only membership.
 *
 * The corpus is deliberately small but adversarial: a long article that
 * mentions a product in passing, a short article about it, Japanese text with
 * no spaces, and documents that are semantically near without sharing a word.
 */
const DATABASE_URL = process.env.TSUZURI_TEST_DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

/** Four dimensions is enough to place documents in obviously distinct directions. */
const DIMENSION = 4;

describeIfDb("hybridSearch", () => {
  let handle: ReturnType<typeof createDatabase>;
  let sourceA: string;
  let sourceB: string;

  const corpus = [
    {
      id: "short-rust",
      title: "Rust 1.90 released",
      body: "Rust 1.90 is out. The release focuses on the borrow checker.",
      vector: "[1,0,0,0]",
      published: "2026-08-09T00:00:00Z",
    },
    {
      id: "long-mentions-rust",
      title: "A very long week in review",
      // Mentions Rust more times than the article actually about Rust, but
      // buried in a document many times longer. This is the case that raw term
      // frequency gets wrong and sqrt(length) normalisation gets right, so the
      // corpus has to be built so the two orderings genuinely disagree.
      body: `${"Assorted notes about deployments, meetings and coffee. ".repeat(40)} We mentioned Rust here. Rust came up again. Someone asked about Rust. Rust once more. Rust.`,
      vector: "[0,1,0,0]",
      published: "2026-08-08T00:00:00Z",
    },
    {
      id: "ja-ml",
      title: "機械学習の論文まとめ",
      body: "今週読んだ機械学習の論文をまとめる。自然言語処理の話題が中心。",
      vector: "[0,0,1,0]",
      published: "2026-08-07T00:00:00Z",
    },
    {
      id: "ja-dl",
      title: "ディープラーニング入門",
      // Semantically adjacent to ja-ml but shares no query term with it.
      body: "ニューラルネットワークの基礎を解説する。",
      vector: "[0,0,0.95,0.05]",
      published: "2026-08-06T00:00:00Z",
    },
    {
      id: "unrelated",
      title: "Bread recipes",
      body: "How to bake sourdough at home.",
      vector: "[0,0,0,1]",
      published: "2026-08-05T00:00:00Z",
    },
  ];

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 4 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);

    const [a] = await handle.sql<{ id: string }[]>`
      INSERT INTO sources (user_id, kind, url) VALUES (${DEFAULT_USER_ID}, 'feed', 'https://a.example/feed')
      RETURNING id
    `;
    const [b] = await handle.sql<{ id: string }[]>`
      INSERT INTO sources (user_id, kind, url) VALUES (${DEFAULT_USER_ID}, 'feed', 'https://b.example/feed')
      RETURNING id
    `;
    sourceA = (a as { id: string }).id;
    sourceB = (b as { id: string }).id;

    await ensureItemEmbeddings(handle.sql, DIMENSION);

    for (const doc of corpus) {
      await handle.sql`
        INSERT INTO items (id, url, canonical_url, title, published_at, search_text)
        VALUES (
          ${doc.id}, ${`https://example.com/${doc.id}`}, ${`https://example.com/${doc.id}`},
          ${doc.title}, ${doc.published}, ${`${doc.title} ${doc.body}`}
        )
      `;
      await handle.sql`
        INSERT INTO item_sources (item_id, source_id)
        VALUES (${doc.id}, ${doc.id === "unrelated" ? sourceB : sourceA})
      `;
      await insertEmbeddings(handle.sql, [{ itemId: doc.id, vector: doc.vector }]);
    }

    // One item read, so unreadOnly has something to exclude.
    await handle.sql`
      INSERT INTO item_state (user_id, item_id, read_at)
      VALUES (${DEFAULT_USER_ID}, 'short-rust', now())
    `;
  });

  afterAll(async () => {
    await handle?.close();
  });

  const search = (options: Partial<Parameters<typeof hybridSearch>[1]> & { terms: string[] }) =>
    hybridSearch(handle.sql, {
      limit: 10,
      userId: DEFAULT_USER_ID,
      ...options,
    });

  describe("text arm", () => {
    test("an exact product name finds the article about it", async () => {
      const { hits } = await search({ terms: ["Rust"] });
      expect(hits.map((h) => h.id)).toContain("short-rust");
    });

    test("length normalisation puts the short article about a term above the long one mentioning it", async () => {
      // The count is raw term frequency, so without the sqrt(length)
      // correction this ordering is not guaranteed by anything.
      const { hits } = await search({ terms: ["Rust"] });
      const ids = hits.map((h) => h.id);
      expect(ids.indexOf("short-rust")).toBeLessThan(ids.indexOf("long-mentions-rust"));
    });

    test("a Japanese substring query matches inside an unspaced phrase", async () => {
      // The reason for grams: PostgreSQL's own parser takes 機械学習の論文まとめ
      // as one word and finds nothing for 機械学習.
      const { hits } = await search({ terms: ["機械学習"] });
      expect(hits.map((h) => h.id)).toContain("ja-ml");
    });

    test("terms are OR'd, so a multi-word query still returns something", async () => {
      // Requiring all of them would leave an agent's phrasing empty-handed.
      const { hits } = await search({ terms: ["Rust", "機械学習", "sourdough"] });
      const ids = hits.map((h) => h.id);
      expect(ids).toContain("short-rust");
      expect(ids).toContain("ja-ml");
      expect(ids).toContain("unrelated");
    });

    test("query syntax typed by a user is literal, not operators", async () => {
      const syntax = ["(OR)", "-Rust", '"quoted"', "it's", "a\\b", "Rust:*", "!Rust", "&", "|"];
      expect((await search({ terms: syntax })).hits).toEqual([]);
    });

    test("no terms yields no hits rather than everything", async () => {
      expect((await search({ terms: [] })).hits).toEqual([]);
    });

    test("publishedAt is ISO 8601, matching every other endpoint", async () => {
      // Drizzle replaces the client's type parsers, so raw queries on the same
      // client get PostgreSQL's text format instead. Two shapes for one field
      // across two endpoints is a trap for anything consuming the API.
      const { hits } = await search({ terms: ["Rust"] });
      const publishedAt = hits[0]?.publishedAt as string;
      expect(publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Number.isNaN(new Date(publishedAt).getTime())).toBe(false);
    });

    test("returns a highlighted snippet for text matches", async () => {
      const { hits } = await search({ terms: ["Rust"] });
      const hit = hits.find((h) => h.id === "short-rust");
      expect(hit?.snippet).toContain("Rust");
    });
  });

  describe("scores survive every filter combination", () => {
    const cases: { name: string; options: Record<string, unknown> }[] = [
      { name: "no filters", options: {} },
      { name: "since", options: { since: new Date("2026-08-01T00:00:00Z") } },
      { name: "sourceIds", options: { sourceIds: undefined } },
      { name: "unreadOnly", options: { unreadOnly: true } },
      {
        name: "since + unreadOnly",
        options: { since: new Date("2026-08-01T00:00:00Z"), unreadOnly: true },
      },
    ];

    for (const { name, options } of cases) {
      test(name, async () => {
        const resolved = "sourceIds" in options ? { ...options, sourceIds: [sourceA] } : options;
        const { hits } = await search({ terms: ["Rust"], ...resolved });
        expect(hits.length).toBeGreaterThan(0);
        // A collapsed ranking shows up as every hit tying at rank 1.
        expect(hits.every((h) => h.rrf > 0)).toBe(true);
      });
    }

    test("raw text scores are counts of the term", async () => {
      const scores = await textScores(handle.sql, ["Rust"]);
      expect(scores).toEqual([
        { id: "long-mentions-rust", score: 5 },
        { id: "short-rust", score: 2 },
      ]);
    });
  });

  describe("filters", () => {
    test("since excludes older items", async () => {
      const { hits } = await search({
        terms: ["Rust", "sourdough"],
        since: new Date("2026-08-09T00:00:00Z"),
      });
      expect(hits.map((h) => h.id)).toEqual(["short-rust"]);
    });

    test("sourceIds restricts to one subscription", async () => {
      const { hits } = await search({ terms: ["Rust", "sourdough"], sourceIds: [sourceB] });
      expect(hits.map((h) => h.id)).toEqual(["unrelated"]);
    });

    test("unreadOnly excludes what has been read", async () => {
      const { hits } = await search({ terms: ["Rust"], unreadOnly: true });
      expect(hits.map((h) => h.id)).not.toContain("short-rust");
    });

    test("filters apply to the vector arm too, not only the text arm", async () => {
      // Filtering after fusion would let a filtered-out item back in through
      // the vector side.
      const { hits } = await search({
        terms: ["Rust"],
        queryVector: "[1,0,0,0]",
        unreadOnly: true,
      });
      expect(hits.map((h) => h.id)).not.toContain("short-rust");
    });

    test("the vector arm finds what passes behind many nearer ones that do not", async () => {
      // An HNSW index looks at the 40 nearest and filters those.
      const near = Array.from({ length: 200 }, (_, i) => `near-${i}`);
      const ids = [...near, "behind"];
      try {
        await handle.sql`
          INSERT INTO items (id, url, canonical_url, title, published_at, search_text)
          SELECT id, 'https://example.com/' || id, 'https://example.com/' || id, id, now(), ''
          FROM unnest(${ids}::text[]) AS id
        `;
        await insertEmbeddings(handle.sql, [
          ...near.map((itemId, i) => ({ itemId, vector: `[1,${i / 10_000},0,0]` })),
          { itemId: "behind", vector: "[1,0.3,0,0]" },
        ]);
        await handle.sql`
          INSERT INTO item_state (user_id, item_id, read_at)
          SELECT ${DEFAULT_USER_ID}, id, now() FROM unnest(${near}::text[]) AS id
        `;
        const { hits } = await search({
          terms: ["nothing-has-this"],
          queryVector: "[1,0,0,0]",
          unreadOnly: true,
        });
        expect(hits.map((h) => h.id)).toEqual(["behind"]);
      } finally {
        await handle.sql`DELETE FROM items WHERE id = ANY(${ids}::text[])`;
      }
    });
  });

  describe("everything with all of the words", () => {
    const ids = async (...terms: string[]) =>
      (
        await itemIdsWithTerms(handle.sql, {
          terms,
          userId: DEFAULT_USER_ID,
          sourceIds: null,
          tagId: null,
          until: "2100-01-01T00:00:00Z",
        })
      ).toSorted();

    test("has every word, in whatever order and case", async () => {
      expect(await ids("rust")).toEqual(["long-mentions-rust", "short-rust"]);
      expect(await ids("CHECKER", "rust", "Rust")).toEqual(["short-rust"]);
      expect(await ids("機械学習", "話題")).toEqual(["ja-ml"]);
      expect(await ids("rust", "sourdough")).toEqual([]);
    });

    test("an operator is a word like any other, and no words are nothing", async () => {
      expect(await ids("rust", "OR", "sourdough")).toEqual([]);
      expect(await ids("rust", "|", "sourdough")).toEqual([]);
      expect(await ids("!!!")).toEqual([]);
      expect(await ids()).toEqual([]);
    });

    test("an unfinished word goes on only when no article has it as it is", async () => {
      expect(await ids("sourd")).toEqual(["unrelated"]);
      expect(await ids("rust", "check")).toEqual(["short-rust"]);
      expect(await ids("how", "a")).toEqual([]);
    });
  });

  describe("vector arm", () => {
    test("finds a semantic neighbour that shares no query term", async () => {
      // ja-dl contains none of the query's characters; only the vector arm can
      // reach it.
      const { hits } = await search({ terms: ["機械学習"], queryVector: "[0,0,1,0]" });
      const ids = hits.map((h) => h.id);
      expect(ids).toContain("ja-ml");
      expect(ids).toContain("ja-dl");
    });

    test("reports hybrid mode and per-arm ranks", async () => {
      const result = await search({ terms: ["機械学習"], queryVector: "[0,0,1,0]" });
      expect(result.mode).toBe("hybrid");
      const jaMl = result.hits.find((h) => h.id === "ja-ml");
      expect(jaMl?.textRank).toBeGreaterThan(0);
      expect(jaMl?.vectorRank).toBeGreaterThan(0);
    });

    test("an item found only by vector has no text rank", async () => {
      const result = await search({ terms: ["機械学習"], queryVector: "[0,0,1,0]" });
      expect(result.hits.find((h) => h.id === "ja-dl")?.textRank).toBeNull();
    });

    test("the distance ceiling keeps unrelated neighbours out of the tail", async () => {
      // Without a ceiling the arm returns its nearest N however far away they
      // are, filling the result set with whatever exists.
      const far = await search({
        terms: ["機械学習"],
        queryVector: "[0,0,1,0]",
        maxDistance: 0.01,
      });
      expect(far.hits.map((h) => h.id)).not.toContain("unrelated");

      const wide = await search({
        terms: ["機械学習"],
        queryVector: "[0,0,1,0]",
        maxDistance: 2,
      });
      expect(wide.hits.map((h) => h.id)).toContain("unrelated");
    });

    test("an article found by vector does not make a whole word count as unfinished", async () => {
      // One hit, first by vector, beside another that has the word.
      await handle.sql`
        INSERT INTO items (id, url, canonical_url, title, published_at, search_text) VALUES
          ('word', 'https://e.com/word', 'https://e.com/word', 'w', '2026-01-01', 'zig'),
          ('longer-word', 'https://e.com/longer', 'https://e.com/longer', 'l', '2026-01-04', 'zigzag zigzag zigzag'),
          ('by-vector', 'https://e.com/v', 'https://e.com/v', 'v', '2026-01-03', 'nothing')
      `;
      await insertEmbeddings(handle.sql, [{ itemId: "by-vector", vector: "[0.5,0.5,0.5,0.5]" }]);
      try {
        const { hits } = await search({
          terms: ["zig"],
          queryVector: "[0.5,0.5,0.5,0.5]",
          limit: 1,
        });
        expect(hits.map((h) => h.id)).toEqual(["by-vector"]);
      } finally {
        await handle.sql`DELETE FROM items WHERE id IN ('word', 'longer-word', 'by-vector')`;
      }
    });

    test("both arms contributing outranks either alone", async () => {
      const { hits } = await search({ terms: ["機械学習"], queryVector: "[0,0,1,0]" });
      // ja-ml is first in both arms; ja-dl only in one.
      expect(hits[0]?.id).toBe("ja-ml");
      expect((hits[0]?.rrf ?? 0) > (hits[1]?.rrf ?? 0)).toBe(true);
    });
  });

  describe("degradation", () => {
    test("without a query vector the mode is text-only and vector ranks are null", async () => {
      const result = await search({ terms: ["Rust"] });
      expect(result.mode).toBe("text-only");
      expect(result.hits.every((h) => h.vectorRank === null)).toBe(true);
      expect(result.hits.every((h) => h.rrf > 0)).toBe(true);
    });

    test("text-only returns the same shape as hybrid", async () => {
      const textOnly = await search({ terms: ["Rust"] });
      const hybrid = await search({ terms: ["Rust"], queryVector: "[1,0,0,0]" });
      expect(Object.keys(textOnly.hits[0] ?? {}).sort()).toEqual(
        Object.keys(hybrid.hits[0] ?? {}).sort(),
      );
    });

    test("reports the same mode whether or not the query has terms", async () => {
      // mode used to be decided from queryVector alone on the empty path, and
      // from queryVector plus the table's existence on the real one. With no
      // vector table an empty query claimed hybrid while a real one admitted
      // text-only, on the same install.
      const withTerms = await search({ terms: ["Rust"], queryVector: "[1,0,0,0]" });
      const withoutTerms = await search({ terms: [], queryVector: "[1,0,0,0]" });
      expect(withoutTerms.mode).toBe(withTerms.mode);
      expect(withoutTerms.hits).toEqual([]);
    });

    test("respects the limit", async () => {
      const { hits } = await search({
        terms: ["Rust", "機械学習", "sourdough"],
        queryVector: "[1,0,0,0]",
        limit: 2,
      });
      expect(hits).toHaveLength(2);
    });
  });
});

/** What counts as a match, one text at a time. */
describeIfDb("matching", () => {
  let handle: ReturnType<typeof createDatabase>;

  beforeAll(async () => {
    handle = createDatabase({ url: DATABASE_URL as string, max: 2 });
    await handle.sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await migrate(handle.sql);
  });

  afterAll(async () => {
    await handle?.close();
  });

  /** Which of the texts the term finds, asking the index and then every row. */
  async function found(term: string | string[], texts: string[]): Promise<string[]> {
    const { sql } = handle;
    await sql`DELETE FROM items`;
    for (const text of texts) {
      await sql`
        INSERT INTO items (id, url, canonical_url, published_at, search_text)
        VALUES (${text}, ${text}, ${text}, now(), ${text})
      `;
    }
    const answers: string[][] = [];
    for (const scan of ["enable_seqscan", "enable_bitmapscan"]) {
      const { hits } = await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ${scan} = off`);
        return hybridSearch(tx as unknown as typeof sql, {
          terms: [term].flat(),
          limit: 50,
          userId: DEFAULT_USER_ID,
        });
      });
      answers.push(texts.filter((text) => hits.some((hit) => hit.id === text)));
      // The excerpt follows the same rules, so what is found is also shown.
      for (const hit of hits) expect(hit.snippet).toContain('<span class="keyword">');
    }
    expect(answers[1]).toEqual(answers[0] as string[]);
    return answers[0] as string[];
  }

  const cases: { name: string; term: string; yes: string[]; no: string[] }[] = [
    {
      name: "a word is not found inside another",
      term: "AI",
      yes: ["生成AIの話", "ai", "(AI)", "AI2026"],
      no: ["He said so", "email", "AIR"],
    },
    {
      name: "having every pair of characters is not having the term",
      term: "東京都",
      yes: ["東京都の天気"],
      no: ["東京と京都", "京都"],
    },
    { name: "one character", term: "猫", yes: ["猫が好き", "黒猫", "猫"], no: ["犬"] },
    { name: "width and case", term: "ブログ", yes: ["ﾌﾞﾛｸﾞ", "ブログ"], no: ["プログ"] },
    { name: "full-width letters", term: "ｒｕｓｔ", yes: ["Rust 1.90"], no: ["trust"] },
    {
      name: "letters and digits, with and without a space",
      term: "iPhone15",
      yes: ["iPhone 15 Pro", "iphone15"],
      no: ["iPhone 1", "iPhone 150"],
    },
    { name: "symbols", term: "C++", yes: ["C++ and C", "c++20"], no: ["C#", "C"] },
    { name: "a version", term: "1.90", yes: ["Rust 1.90"], no: ["1.9", "190"] },
    {
      name: "a word with a letter from Latin Extended Additional",
      term: "ng",
      yes: [],
      no: ["tiếng"],
    },
    { name: "Vietnamese", term: "VIỆT", yes: ["tiếng Việt"], no: ["Vi"] },
    { name: "an accent without a composed letter", term: "nà", yes: [], no: ["ọ̀nà"] },
    { name: "a sign among the letters", term: "a", yes: ["a÷b"], no: ["ab"] },
    { name: "a part of ㍿", term: "株式", yes: ["㍿の話"], no: ["株"] },
    { name: "accents", term: "café", yes: ["Café au lait"], no: ["cafe", "caf"] },
    { name: "Cyrillic", term: "москва", yes: ["Москва"], no: ["Московский"] },
    { name: "quotes and backslashes", term: "a\\'b", yes: ["a\\'b"], no: ["ab", "a'b"] },
    { name: "Greek capitals", term: "ΣΟΦΟΣ", yes: ["ο σοφος"], no: ["σοφοι"] },
    { name: "decomposed Korean", term: "뉴스", yes: ["한국어 뉴스".normalize("NFD")], no: ["뉴"] },
    { name: "outside the BMP", term: "𠮷野家", yes: ["𠮷野家の牛丼"], no: ["吉野家"] },
  ];
  for (const { name, term, yes, no } of cases) {
    test(`${name}: ${term}`, async () => {
      expect(await found(term, [...yes, ...no])).toEqual(yes);
    });
  }

  test("an unfinished word finds something, but only when the whole word does not", async () => {
    expect(await found("rus", ["Rust 1.90", "trust"])).toEqual(["Rust 1.90"]);
    expect(await found("rus", ["Rust 1.90", "Rus"])).toEqual(["Rus"]);
  });

  test("an unfinished word is not hidden by another that is whole", async () => {
    const articles = ["Rust 1.90", "sourdough", "Rustic"];
    expect(await found(["rust", "sourd"], articles)).toEqual(["Rust 1.90", "sourdough"]);
    expect(await found(["sourd", "rust"], articles)).toEqual(["Rust 1.90", "sourdough"]);
    expect(await found(["Rust", "RUST", "sourd", "SOURD"], articles)).toEqual([
      "Rust 1.90",
      "sourdough",
    ]);
  });

  test("a second attempt is only made for a word that could go on", async () => {
    const searches = async (term: string) => {
      let count = 0;
      const counted = createDatabase({ url: DATABASE_URL as string, max: 1 });
      counted.sql.options.debug = (_connection, query) => {
        if (query.includes("text_arm AS")) count += 1;
      };
      await hybridSearch(counted.sql, { terms: [term], limit: 5, userId: DEFAULT_USER_ID });
      await counted.close();
      return count;
    };
    expect(await searches("存在しない語")).toBe(1);
    expect(await searches("nonexistent")).toBe(2);
  });

  test("a pasted page is one term, looked for to its last character", async () => {
    const { sql } = handle;
    await sql`DELETE FROM items`;
    // No spaces and no words, so every character would begin a gram.
    const page = Array.from({ length: 60_000 }, (_, i) =>
      String.fromCodePoint(0x4e00 + ((i * 7) % 20_000)),
    ).join("");
    await sql`
      INSERT INTO items (id, url, canonical_url, published_at, search_text)
      VALUES ('whole', 'whole', 'whole', now(), ${`${page}。`}),
             ('cut', 'cut', 'cut', now(), ${`${page.slice(0, -1)}。`})
    `;
    expect(await textScores(sql, [page])).toEqual([{ id: "whole", score: 1 }]);
  });

  test.each([
    // 80,000 characters, and their key has 120,000.
    ["many short words", "a ".repeat(40_000)],
    // One character that NFKC writes out as 18: the key has 540,000.
    ["characters that stand for many", "\u{fdfa}".repeat(30_000)],
  ])("the end of an article of %s is found", async (_, text) => {
    const { sql } = handle;
    await sql`DELETE FROM items`;
    await sql`
      INSERT INTO items (id, url, canonical_url, published_at, search_text)
      VALUES ('long', 'long', 'long', now(), ${`${text}猫`})
    `;
    expect(await textScores(sql, ["猫"])).toEqual([{ id: "long", score: 1 }]);
  });

  test("case does not depend on the locale of the database", async () => {
    const [row] = await handle.sql`
      SELECT search_key(${"МОСКВА İstanbul ÉTÉ"}::text COLLATE "C") AS key
    `;
    expect(row?.key).toBe("\x1fмосква\x1f\x1fistanbul\x1f\x1fété\x1f");
  });

  test("piles of marks from before are cut down before the index is made", async () => {
    const { sql } = handle;
    await sql`DELETE FROM items`;
    // Back to the day before the migration.
    await sql.unsafe(`
      DROP INDEX items_search_grams;
      DROP FUNCTION search_key, search_vector, search_query, search_lexeme;
      DELETE FROM schema_migrations WHERE name = '0011_search_bigrams.sql';
    `);
    const written = "ガ é ภาษาไทย ｶﾞ हिन्दी".normalize("NFD");
    const pile = (marks: string, times: number) => `a${marks.repeat(times)}b`;
    const piles = [
      "\u0301\u0316",
      "\u093c\u0951",
      "\u0653\u0655",
      "\uff9e\uff9f",
      "\u{1d165}\u{1d16e}",
    ];
    await sql`
      INSERT INTO items (id, url, canonical_url, published_at, search_text) VALUES
        ('written', 'written', 'written', now(), ${written})
    `;
    for (const [i, marks] of piles.entries()) {
      const id = `pile-${i}`;
      await sql`
        INSERT INTO items (id, url, canonical_url, published_at, search_text)
        VALUES (${id}, ${id}, ${id}, now(), ${pile(marks, 50_000)})
      `;
    }
    await migrate(sql);
    expect(await sql`SELECT search_text AS text FROM items ORDER BY id`).toMatchObject([
      ...piles.map((marks) => ({ text: pile(marks, 15) })),
      { text: written },
    ]);
  });

  test("a text too long for the index is still stored, and found by its beginning", async () => {
    // Every pair is a different one of 8 bytes, the worst case for a tsvector's 1 MB.
    let text = "はじめに";
    const pairs = new Set<string>();
    for (let i = 0, last = ""; i < 150_000; i++) {
      const next = String.fromCodePoint(0x20000 + ((i >> 1) % (i % 2 ? 39_989 : 40_009)));
      text += next;
      pairs.add(last + next);
      last = next;
    }
    expect(pairs.size).toBe(150_000);
    await handle.sql`DELETE FROM items`;
    await handle.sql`
      INSERT INTO items (id, url, canonical_url, published_at, search_text)
      VALUES ('long', 'long', 'long', now(), ${`${text} ${"w".repeat(5000)}`})
    `;
    const { hits } = await hybridSearch(handle.sql, {
      terms: ["はじめに"],
      limit: 1,
      userId: DEFAULT_USER_ID,
    });
    expect(hits.map((hit) => hit.id)).toEqual(["long"]);
  });
});
