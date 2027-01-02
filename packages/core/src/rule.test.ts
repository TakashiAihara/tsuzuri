import { describe, expect, test } from "bun:test";

import { feedRuleSchema, pageRuleSchema } from "./rule.ts";

const problems = (rule: unknown) =>
  feedRuleSchema
    .safeParse(rule)
    .error?.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);

describe("feedRuleSchema", () => {
  test("a selector alone, or a list of them, is short for `from`", () => {
    expect(
      feedRuleSchema.parse({ fields: { title: " media:title ", image: ["a/@url", "b/@url"] } }),
    ).toEqual({
      fields: { title: { from: "media:title" }, image: { from: ["a/@url", "b/@url"] } },
    });
  });

  test("a rule may only change what the feed says", () => {
    const fields = {
      title: { replace: [{ pattern: "^PR: ", with: "" }] },
      publishedAt: { timezone: "Asia/Tokyo" },
    };
    expect(feedRuleSchema.parse({ fields })).toEqual({ fields });
  });

  test.each([
    ["a field there is not", { fields: { titel: "x" } }, /titel/],
    ["a setting there is not", { fields: { title: { form: "x" } } }, /fields\.title.*form/],
    ["an empty selector", { fields: { title: "" } }, /empty selector/],
    ["a field without anything said about it", { fields: { title: {} } }, /says nothing/],
    ["two origins", { fields: { title: { from: "a", template: "b" } } }, /give one/],
    [
      "a broken pattern",
      { fields: { title: { replace: [{ pattern: "(", with: "" }] } } },
      /not a regular expression/,
    ],
    ["a zone there is not", { fields: { publishedAt: { timezone: "Mars" } } }, /not a time zone/],
    ["a zone for a title", { fields: { title: { from: "a", timezone: "UTC" } } }, /timezone/],
    ["rows, which a feed has already", { rows: { type: "xpath", each: "//a" } }, /rows/],
  ])("refuses %s", (_name, rule, message) => {
    expect(problems(rule)?.join("\n")).toMatch(message);
  });
});

describe("pageRuleSchema", () => {
  test("keeps what it is given, and fills in how it is fetched", () => {
    const rule = {
      fetch: { robots: "ignore" },
      rows: { type: "xpath", each: "//li", allowEmpty: true },
      fields: { url: ".//a" },
    };
    expect(pageRuleSchema.parse(rule)).toEqual({
      fetch: { type: "http", robots: "ignore" },
      rows: { type: "xpath", each: "//li", allowEmpty: true },
      fields: { url: { from: ".//a" } },
    });
  });
});

describe("a rule for a bucket", () => {
  const key = ["$", "{R2}"].join("");
  const rule = (fetch: object) => ({
    fetch: { type: "s3", ...fetch },
    rows: { type: "parquet" },
    fields: { url: "link" },
  });
  const refused = (fetch: object) =>
    pageRuleSchema.safeParse(rule(fetch)).error?.issues.map((issue) => issue.message);

  test("says which key it is asked with, and how many objects are read", () => {
    expect(pageRuleSchema.parse(rule({ accessKeyId: "abc", secretAccessKey: key })).fetch).toEqual({
      type: "s3",
      accessKeyId: "abc",
      secretAccessKey: key,
      region: "auto",
      newest: 10,
    });
    expect(pageRuleSchema.parse(rule({})).fetch).toEqual({
      type: "s3",
      region: "auto",
      newest: 10,
    });
  });

  test.each([
    [{ accessKeyId: "abc", secretAccessKey: "sesame" }, /no place for a key/],
    [{ accessKeyId: "abc", secretAccessKey: `${key}sesame` }, /no place for a key/],
    [{ accessKeyId: "abc" }, /go together/],
    [{ secretAccessKey: key }, /go together/],
    [{ accessKeyId: "a\nb", secretAccessKey: key }, /not an access key id/],
    [{ accessKeyId: key, secretAccessKey: key }, /is written out/],
    [{ region: "a/b" }, /not a region/],
    [{ newest: 0 }, /1/],
    [{ newest: 101 }, /100/],
    [{ headers: { a: "b" } }, /headers/],
  ])("refuses %o", (fetch, message) => {
    expect(refused(fetch)?.join("\n")).toMatch(message);
  });

  test("a way of fetching there is not is refused, and a feed has only one", () => {
    expect(pageRuleSchema.safeParse(rule({ type: "ftp" })).success).toBe(false);
    expect(pageRuleSchema.safeParse({ ...rule({}), fetch: [] }).success).toBe(false);
    expect(feedRuleSchema.safeParse({ fetch: { type: "s3" } }).success).toBe(false);
  });
});

describe("what a rule sends along", () => {
  /** Written this way so that no template string is meant. */
  const ref = (name: string) => `$\{${name}}`;
  const KEY = ref("KEY");
  const issues = (fetch: unknown) => problems({ fetch })?.join("\n");

  test("headers and parameters, with secrets by name", () => {
    const fetch = {
      headers: { Authorization: `Bearer ${KEY}`, "Accept-Language": "ja" },
      query: { api_key: KEY, per_page: "20" },
    };
    expect(feedRuleSchema.parse({ fetch })).toEqual({ fetch: { type: "http", ...fetch } });
  });

  test.each([
    ["a credential", { headers: { authorization: "Bearer abc" } }, /no place for one/],
    ["one among the parameters", { query: { api_key: "abc" } }, /no place for one/],
    ["a secret in small letters", { query: { q: ref("key") } }, /in capitals/],
    ["a header the pipeline sets", { headers: { "User-Agent": "x" } }, /not a rule's to set/],
    ["a piece of the answer", { headers: { Range: "bytes=20-" } }, /not a rule's to set/],
    ["a header over two lines", { headers: { "x-a": "1\nx-b: 2" } }, /on one line/],
    ["a name no header has", { headers: { "x a": "1" } }, /not the name of a header/],
    ["robots.txt for a feed, which is not asked", { robots: "ignore" }, /robots/],
    ["a way of fetching there is not", { type: "command" }, /type/],
  ])("refuses %s", (_name, fetch, message) => {
    expect(issues(fetch)).toMatch(message);
  });

  test("a refused credential is not repeated", () => {
    expect(issues({ headers: { authorization: "Bearer abc123" } })).not.toContain("abc123");
  });
});
