import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import type { PageRule } from "@tsuzuri/core";
import { writeParquet } from "@tsuzuri/store";

import { readPage } from "../page-source.ts";
import { checkSourceConfig } from "../registry.ts";
import { RuleError } from "./fields.ts";

/**
 * Written by DuckDB 2.0.1, packed with zstd, from two rows:
 *
 *   SELECT * FROM (VALUES
 *     (1234567890123456789::BIGINT, 'First one', DATE '2026-12-30',
 *      TIMESTAMP '2026-12-30 10:00:00.123', TIMESTAMPTZ '2026-12-30 10:00:00+09',
 *      {'name': 'Ada', 'tags': ['x', 'y']}, [{'url': 'https://example.com/1.png'}],
 *      '{"lead":"O&#39;Neil","n":12345678901234567890}'::JSON, 12.34::DECIMAL(10, 2),
 *      '\xDE\xAD'::BLOB, UUID '00000000-0000-0000-0000-000000000001', MAP {'lang': 'ja'}),
 *     (2, '二つ目', DATE '2026-12-31', TIMESTAMP '2026-12-31 00:30:00',
 *      NULL, NULL, [], NULL, NULL, NULL, NULL, NULL)
 *   ) t(id, title, day, local_time, moment, author, images, extra, price, hash, uid, meta)
 */
const FIXTURE = new URL("../fixtures/articles.parquet", import.meta.url);

/**
 * Written by pyarrow 27 from one row: `id` decimal128(38, 0), `price`
 * decimal128(10, 2), `prices` a list of such, `hash` and `text` binary, `times`
 * a struct of a timestamp without a zone and one in UTC, `by_name` a map to
 * timestamps without a zone.
 */
const VALUES = new URL("../fixtures/values.parquet", import.meta.url);

/**
 * Written by hyparquet-writer from one row, with the list `names` marked by its
 * logical type alone, which no converted type goes with.
 */
const LIST = new URL("../fixtures/logical-list.parquet", import.meta.url);

const FIELDS = {
  url: { template: "https://example.com/{id}" },
  title: "title",
  author: "author.name",
  publishedAt: { from: "local_time", timezone: "Asia/Tokyo" },
  image: "images[0].url",
  summary: ["extra.lead", "title"],
};

function read(bodies: Uint8Array[], fields: Record<string, unknown> = FIELDS, rows = {}) {
  const rule = checkSourceConfig("rule", { rows: { type: "parquet", ...rows }, fields });
  return readPage(
    rule as PageRule,
    bodies.map((body, at) => ({
      body,
      contentType: null,
      url: `https://example.com/files/part%20${at}.parquet`,
    })),
  );
}

async function items(...args: Parameters<typeof read>) {
  const result = await read(...args);
  if ("error" in result) throw new Error(result.error);
  return result.items;
}

async function failure(...args: Parameters<typeof read>) {
  const result = await read(...args).catch((error: unknown) => {
    if (error instanceof RuleError) return { error: error.message };
    throw error;
  });
  if (!("error" in result)) throw new Error("it was read");
  return result.error;
}

const table = (...titles: string[]) =>
  writeParquet(
    titles.map((title, id) => ({ id: `${title}-${id}`, title })),
    { id: "STRING", title: "STRING" },
  );
const footerOf = (body: Buffer) => body.length - 8 - body.readUInt32LE(body.length - 8);
const SHORT = { url: FIELDS.url, title: "title" };

describe("a table in Parquet", () => {
  test("each row becomes an article, from nested columns as well", async () => {
    // As a Buffer, and in the middle of its memory, which is how one arrives.
    const file = await readFile(FIXTURE);
    const body = Buffer.concat([Buffer.from("before"), file]).subarray(6);
    const [first, second] = await items([body]);
    expect(first).toMatchObject({
      url: "https://example.com/1234567890123456789",
      title: "First one",
      author: "Ada",
      publishedAtRaw: "2026-12-30T01:00:00.123Z",
      imageUrl: "https://example.com/1.png",
      summary: "O'Neil",
    });
    expect(second).toMatchObject({
      url: "https://example.com/2",
      title: "二つ目",
      author: null,
      publishedAtRaw: "2026-12-30T15:30:00.000Z",
      imageUrl: null,
      summary: "二つ目",
    });
  });

  test("what is kept of a row is the columns the rule asks, as JSON would have them", async () => {
    const all = [..."day moment author images extra price uid meta".split(" ")];
    const [first, second] = await items([await readFile(FIXTURE)], {
      ...SHORT,
      content: { template: all.map((column) => `{${column}}`).join("") },
    });
    expect(first?.delivered).toEqual({
      id: "1234567890123456789",
      title: "First one",
      day: "2026-12-30",
      moment: "2026-12-30T01:00:00.000Z",
      author: { name: "Ada", tags: ["x", "y"] },
      images: [{ url: "https://example.com/1.png" }],
      extra: { lead: "O&#39;Neil", n: "12345678901234567890" },
      price: "12.34",
      uid: "00000000-0000-0000-0000-000000000001",
      meta: { lang: "ja" },
    });
    expect(second?.delivered).toMatchObject({ id: 2, moment: null, author: null, images: [] });
  });

  test("numbers keep their digits, bytes and times say what they are, nested as well", async () => {
    const [item] = await items([await readFile(VALUES)], {
      url: { template: "https://example.com/{id}" },
      summary: { template: "{price}{prices}{hash}{text}{times}{by_name}" },
    });
    expect(item?.url).toBe("https://example.com/1234567890123456789");
    expect(item?.delivered).toEqual({
      id: "1234567890123456789",
      price: "-0.05",
      prices: ["1.50", null],
      hash: "deadbeef",
      text: "日本",
      times: { here: "2026-12-30T09:00:00.000", moment: "2026-12-30T09:00:00.000Z" },
      by_name: { a: "2026-12-30T09:00:00.000" },
    });
  });

  test("a day starts when it does in the zone the rule names, a moment is one everywhere", async () => {
    const body = await readFile(FIXTURE);
    const dated = async (from: string) =>
      (await items([body], { ...SHORT, publishedAt: { from, timezone: "Asia/Tokyo" } }))[0]
        ?.publishedAtRaw;
    expect(await dated("day")).toBe("2026-12-29T15:00:00.000Z");
    expect(await dated("moment")).toBe("2026-12-30T01:00:00.000Z");
  });

  test("a list that is only said to be one in the newer way is a list", async () => {
    const [item] = await items([await readFile(LIST)], { url: "id", title: "names[1]" });
    expect(item?.title).toBe("b");
  });

  test("several files are one table, and an older one may lack a column", async () => {
    const newer = writeParquet([{ id: "new", title: "New", thumb: "/new.png" }], {
      id: "STRING",
      title: "STRING",
      thumb: "STRING",
    });
    const found = await items([newer, table("Old")], { ...SHORT, image: "thumb" });
    expect(found.map((item) => [item.title, item.imageUrl])).toEqual([
      ["New", "https://example.com/new.png"],
      ["Old", null],
    ]);
  });
});

describe("a table that does not fit", () => {
  test.each([
    [{ ...SHORT, image: "thumb" }, "fields.image: there is no column thumb, only id, title"],
    [
      { ...SHORT, author: ["by.name", "['written by']"] },
      "fields.author: there is no column by.name or ['written by'], only id, title",
    ],
    [
      { ...SHORT, summary: { template: "{title} in {section}" } },
      "fields.summary: there is no column section, only id, title",
    ],
  ])("a column that is gone is missed: %o", async (fields, message) => {
    expect(await failure([table("One")], fields)).toBe(message);
  });

  test.each([
    ["author.nmae", "author.nmae"],
    ["images[0].link", "images[0].link"],
    ["images[*].link", "images[*].link"],
  ])("a column inside another is missed as well: %s", async (from, name) => {
    const fields = { ...SHORT, author: from };
    expect(await failure([await readFile(FIXTURE)], fields)).toStartWith(
      `fields.author: there is no column ${name}, only id, title, day, `,
    );
  });

  test.each(["extra.nothing", "meta.nothing", "author.tags[5]", "images[7].url"])(
    "what only a row can lack is no missing column: %s",
    async (from) => {
      const [item] = await items([await readFile(FIXTURE)], { ...SHORT, author: from });
      expect(item?.author).toBeNull();
    },
  );

  test("of several columns for a field one will do", async () => {
    const [item] = await items([table("One")], { ...SHORT, author: ["by", "title"] });
    expect(item?.author).toBe("One");
  });

  test("no rows is a failure, unless the rule allows it", async () => {
    expect(await failure([table()], SHORT)).toBe("the table has no rows");
    expect(await items([table()], SHORT, { allowEmpty: true })).toEqual([]);
    expect(await items([], SHORT, { allowEmpty: true })).toEqual([]);
  });

  test("a file that is something else, or broken, is said to be that", async () => {
    expect(await failure([Buffer.from("<html>Sign in")])).toBe(
      'part 0.parquet is not a Parquet file; it starts with "<html>Sign in"',
    );
    const cut = (await readFile(FIXTURE)).subarray(0, 1000);
    expect(await failure([cut])).toStartWith("part 0.parquet could not be read as Parquet: ");
  });

  test("the limit is for the rows there are, whatever the file says of itself", async () => {
    const body = Buffer.from(table(...Array.from({ length: 10_001 }, () => "t")));
    // The first thing after the schema is the number of rows: 10,001, to be 9,999.
    body[body.indexOf(Buffer.from([0xa2, 0x9c, 0x01]), footerOf(body))] = 0x9e;
    expect(await failure([body], SHORT)).toStartWith("there are more than 10000 rows");
  });

  test("a number with an impossible number of digits is not written out", async () => {
    const body = await readFile(VALUES);
    // The scale and the precision of `price`: 2 and 10, to be -64 and 10.
    const name = body.indexOf("price", footerOf(body));
    body[body.indexOf(Buffer.from([0x04, 0x15, 0x14]), name)] = 0x7f;
    expect(await failure([body], { url: "id", title: "price" })).toBe(
      "a number in price cannot have -64 digits after the point",
    );
  });

  test("a table nobody would read as articles is not read", async () => {
    const large = table(...Array.from({ length: 6000 }, (_, n) => `t${n}`));
    expect(await items([large], SHORT)).toHaveLength(6000);
    expect(await failure([large, large], SHORT)).toStartWith("there are more than 10000 rows");

    // Held once in the file, and once in every article.
    const long = "x".repeat(20_000);
    const repeated = writeParquet(
      Array.from({ length: 3000 }, (_, id) => ({ id: `${id}`, title: "t", body: long })),
      { id: "STRING", title: "STRING", body: "STRING" },
    );
    expect(repeated.length).toBeLessThan(5_000_000);
    expect(await items([repeated], SHORT)).toHaveLength(3000);
    expect(await failure([repeated], { ...SHORT, content: "body" })).toBe(
      "the articles have more than 50000000 characters in all",
    );
  });
});
