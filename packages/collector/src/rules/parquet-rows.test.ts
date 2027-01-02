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
      publishedAtRaw: "2026-12-30T01:00:00.000Z",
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
    // What is kept of a row can be written as JSON.
    expect(first?.delivered).toMatchObject({
      id: "1234567890123456789",
      day: "2026-12-30",
      local_time: "2026-12-30T10:00:00",
      moment: "2026-12-30T01:00:00.000Z",
      author: { name: "Ada", tags: ["x", "y"] },
      extra: { lead: "O&#39;Neil", n: "12345678901234567890" },
      price: 12.34,
      uid: "00000000-0000-0000-0000-000000000001",
      meta: { lang: "ja" },
    });
    expect(second?.delivered).toMatchObject({ id: 2, moment: null, author: null, images: [] });
  });

  test("a day starts when it does in the zone the rule names, a moment is one everywhere", async () => {
    const body = await readFile(FIXTURE);
    const dated = async (from: string) =>
      (await items([body], { ...SHORT, publishedAt: { from, timezone: "Asia/Tokyo" } }))[0]
        ?.publishedAtRaw;
    expect(await dated("day")).toBe("2026-12-29T15:00:00.000Z");
    expect(await dated("moment")).toBe("2026-12-30T01:00:00.000Z");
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

  test("of several columns for a field one will do", async () => {
    const [item] = await items([table("One")], { ...SHORT, author: ["by", "title"] });
    expect(item?.author).toBe("One");
  });

  test("no rows is a failure, unless the rule allows it", async () => {
    expect(await failure([table()], SHORT)).toBe("the table has no rows");
    expect(await items([table()], SHORT, { allowEmpty: true })).toEqual([]);
  });

  test("a file that is something else, or broken, is said to be that", async () => {
    expect(await failure([Buffer.from("<html>Sign in")])).toBe(
      'part 0.parquet is not a Parquet file; it starts with "<html>Sign in"',
    );
    const cut = (await readFile(FIXTURE)).subarray(0, 1000);
    expect(await failure([cut])).toStartWith("part 0.parquet could not be read as Parquet: ");
  });

  test("a table nobody would read as articles is not read", async () => {
    const large = table(...Array.from({ length: 6000 }, (_, n) => `t${n}`));
    expect(await items([large], SHORT)).toHaveLength(6000);
    expect(await failure([large, large], SHORT)).toStartWith("there are more than 10000 rows");
  });
});
