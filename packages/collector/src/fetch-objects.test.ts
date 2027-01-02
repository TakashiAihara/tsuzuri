import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { FetchState } from "@tsuzuri/core";
import { createDeadline } from "./deadline.ts";
import { createFetcher } from "./fetcher.ts";
import { checkSourceConfig, registry, sourceFetch } from "./registry.ts";

/**
 * Subscriptions to what is in a bucket, against a server that speaks as much
 * of S3 as they use. It looks whether a request is signed, not whether it is
 * signed right: that is for s3-signature.test.ts.
 */

type Stored = { body: string; changedAt: string; etag?: string; listedSize?: number };
let objects: Record<string, Stored> = {};
let asked: { path: string; signed: boolean }[] = [];
/** How many objects a page of the listing has. */
let pageSize = 1000;
let broken: Response | null = null;

const escapeXml = (text: string) => text.replace(/&(?!#)/g, "&amp;").replaceAll("'", "&#39;");

const server = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname, searchParams, search } = new URL(request.url);
    const signed = /^AWS4-HMAC-SHA256 Credential=reader\/\d{8}\/auto\/s3\//.test(
      request.headers.get("authorization") ?? "",
    );
    asked.push({ path: decodeURIComponent(pathname + search), signed });
    if (broken) return broken.clone();
    const key = decodeURIComponent(pathname).slice("/bucket/".length);
    if (key) {
      const object = objects[key];
      if (!object) {
        return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      }
      const etag = object.etag ?? `"${Bun.hash(object.body)}"`;
      if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304 });
      return new Response(object.body, { headers: { etag } });
    }
    const keys = Object.keys(objects)
      .filter((name) => name.startsWith(searchParams.get("prefix") ?? ""))
      .sort();
    const from = Number(searchParams.get("continuation-token") ?? 0);
    const contents = keys.slice(from, from + pageSize).map((name) => {
      const { body, changedAt, etag, listedSize = body.length } = objects[name] as Stored;
      return (
        `<Contents><Key>${escapeXml(name)}</Key><LastModified>${changedAt}</LastModified>` +
        `<ETag>&quot;${etag ?? Bun.hash(body)}&quot;</ETag><Size>${listedSize}</Size></Contents>`
      );
    });
    const more = from + pageSize < keys.length;
    return new Response(
      `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<IsTruncated>${more}</IsTruncated>${contents.join("")}` +
        `${more ? `<NextContinuationToken>${from + pageSize}</NextContinuationToken>` : ""}</ListBucketResult>`,
    );
  },
});
const origin = `http://127.0.0.1:${server.port}`;
afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  objects = {};
  asked = [];
  pageSize = 1000;
  broken = null;
});

const post = (id: string, changedAt = "2026-12-31T00:00:00.000Z"): Stored => ({
  body: JSON.stringify([{ id, title: `Post ${id}` }]),
  changedAt,
});

const RULE = {
  fetch: { type: "s3", accessKeyId: "reader", secretAccessKey: ["$", "{BUCKET}"].join("") },
  rows: { type: "json", each: "[*]" },
  fields: { url: { template: "https://example.com/{id}" }, title: "title" },
};

const NEW: FetchState = { etag: null, lastModified: null, contentHash: null };

function run(
  path: string,
  {
    rule = RULE,
    state = NEW,
    secretFor = origin,
    hostMinIntervalMs = 0,
  }: {
    rule?: Record<string, unknown>;
    state?: FetchState;
    secretFor?: string;
    hostMinIntervalMs?: number;
  } = {},
) {
  const fetcher = createFetcher({
    userAgent: "tsuzuri-test/0",
    timeoutMs: 5_000,
    hostMinIntervalMs,
    checkTarget: async () => ({ ok: true }),
    secrets: new Map([["BUCKET", { value: "opensesame", origin: secretFor }]]),
  });
  const deadline = createDeadline(5_000);
  const source = registry.get("rule");
  if (!source) throw new Error("no source for rules");
  return source.fetchItems({
    url: `${origin}${path}`,
    config: checkSourceConfig("rule", rule),
    state,
    fetch: sourceFetch("rule", fetcher, deadline),
    signal: deadline.signal,
  });
}

async function titles(...args: Parameters<typeof run>) {
  const result = await run(...args);
  if (result.status !== "fetched") throw new Error(JSON.stringify(result));
  return result.items.map((item) => item.title);
}

async function failure(...args: Parameters<typeof run>) {
  const result = await run(...args);
  if (result.status !== "failed") throw new Error(JSON.stringify(result));
  return result;
}

describe("one object", () => {
  test("is fetched with a signature, and not again while it is the same", async () => {
    objects["a/posts (1).json"] = post("1");
    const first = await run("/bucket/a/posts (1).json");
    if (first.status !== "fetched") throw new Error(JSON.stringify(first));
    expect(first.items.map((item) => item.url)).toEqual(["https://example.com/1"]);
    // No robots.txt: nobody puts one in a bucket.
    expect(asked).toEqual([{ path: "/bucket/a/posts (1).json", signed: true }]);

    const state = { ...NEW, etag: first.etag ?? null, contentHash: first.contentHash };
    expect(await run("/bucket/a/posts (1).json", { state })).toEqual({
      status: "unchanged",
      reason: "not-modified",
    });
  });

  test("a public bucket is asked without", async () => {
    objects["posts.json"] = post("1");
    const rule = { ...RULE, fetch: { type: "s3" } };
    expect(await titles("/bucket/posts.json", { rule })).toEqual(["Post 1"]);
    expect(asked[0]?.signed).toBe(false);
  });

  test("what the storage has against it is said", async () => {
    expect(await failure("/bucket/gone.json")).toMatchObject({ error: "HTTP 404 (NoSuchKey)" });
  });

  test("a relative address leads nowhere, and not into the bucket", async () => {
    objects["posts.json"] = post("1");
    const rule = { ...RULE, fields: { url: { template: "/posts/{id}" } } };
    expect((await failure("/bucket/posts.json", { rule })).error).toBe(
      'fields.url found nothing that can be opened, for example "/posts/1"',
    );
  });

  test("the key is for the endpoint it is set for, and nowhere in the message", async () => {
    const { error } = await failure("/bucket/posts.json", { secretFor: "https://r2.example" });
    expect(error).toBe(
      `FETCH_SECRET_BUCKET is for https://r2.example and is not sent to ${origin}`,
    );
    expect(asked).toEqual([]);
  });
});

describe("an address with a *", () => {
  test("means the last changed of the objects that fit", async () => {
    objects = {
      "news/dt=2026-12-29/a.json": post("29", "2026-12-29T00:00:00.000Z"),
      "news/dt=2026-12-30/a.json": post("30", "2026-12-30T00:00:00.000Z"),
      "news/dt=2026-12-31/it's & more.json": post("31", "2026-12-31T00:00:00.000Z"),
      "news/dt=2026-12-31/b.txt": post("text", "2026-12-31T00:00:00.000Z"),
      "news/dt=2026-12-31/_SUCCESS.json": { body: "", changedAt: "2026-12-31T00:00:00.000Z" },
      "newsletter/a.json": post("letter"),
    };
    pageSize = 2;
    const rule = { ...RULE, fetch: { ...RULE.fetch, newest: 2 } };
    expect(await titles("/bucket/news/*.json", { rule })).toEqual(["Post 31", "Post 30"]);
    expect(asked.map(({ path }) => path)).toEqual([
      "/bucket?list-type=2&prefix=news/",
      "/bucket?list-type=2&prefix=news/&continuation-token=2",
      "/bucket?list-type=2&prefix=news/&continuation-token=4",
      "/bucket/news/dt=2026-12-31/it's & more.json",
      "/bucket/news/dt=2026-12-30/a.json",
    ]);
    expect(asked.every(({ signed }) => signed)).toBe(true);
  });

  test.each([
    ["*", ["a*b.json", "x/ab.json", "x/y/aXbXc.json"]],
    ["x/*", ["x/ab.json", "x/y/aXbXc.json"]],
    ["*a*b*c.json", ["x/y/aXbXc.json"]],
    ["a%2Ab.json*", ["a*b.json"]],
    ["x/ab*b.json", []],
  ])("%s fits what it should", async (pattern, expected) => {
    for (const key of ["a*b.json", "x/ab.json", "x/y/aXbXc.json"]) objects[key] = post(key);
    const rule = { ...RULE, rows: { ...RULE.rows, allowEmpty: true } };
    const found = await titles(`/bucket/${pattern}`, { rule });
    expect(found.sort()).toEqual(expected.map((key) => `Post ${key}`));
  });

  test("nothing is read again until one of them is another", async () => {
    objects = { "a.json": post("1"), "b.json": post("2") };
    const first = await run("/bucket/*.json");
    if (first.status !== "fetched") throw new Error(JSON.stringify(first));
    const state = { ...NEW, contentHash: first.contentHash };
    asked = [];
    // Written anew, with the same in it.
    objects["a.json"] = post("1", "2027-01-01T00:00:00.000Z");
    expect(await run("/bucket/*.json", { state })).toMatchObject({ status: "unchanged" });
    expect(asked).toHaveLength(1);
    objects["a.json"] = post("3", "2027-01-01T00:00:00.000Z");
    expect(await titles("/bucket/*.json", { state })).toEqual(["Post 3", "Post 2"]);
  });

  test("a list without articles among others that have some is no failure", async () => {
    objects = { "a.json": { ...post("1"), body: "[]" }, "b.json": post("2") };
    expect(await titles("/bucket/*.json")).toEqual(["Post 2"]);
    delete objects["b.json"];
    expect((await failure("/bucket/*.json")).error).toContain("found nothing in a list of 0");
  });

  test("finding no object is a failure, unless the rule allows it", async () => {
    expect((await failure("/bucket/*.json")).error).toBe(
      "no object in the bucket fits the address",
    );
    const rule = { ...RULE, rows: { ...RULE.rows, allowEmpty: true } };
    expect(await titles("/bucket/*.json", { rule })).toEqual([]);
  });

  test("more than is read at once is not downloaded", async () => {
    const large = { body: "x".repeat(6_000_000), changedAt: "2026-12-31T00:00:00.000Z" };
    objects = { "a.json": large, "b.json": large };
    expect((await failure("/bucket/*.json")).error).toStartWith(
      "the 2 newest objects are larger than 10000000 bytes",
    );
    expect(asked).toHaveLength(1);

    for (const object of Object.values(objects)) object.listedSize = 5;
    expect((await failure("/bucket/*.json")).error).toBe(
      "a.json: the document is larger than 4000000 bytes, which is not read",
    );
  });

  test("only the first request waits for the host to have rested", async () => {
    for (const key of ["a", "b", "c", "d"]) objects[`${key}.json`] = post(key);
    const startedAt = performance.now();
    expect(await titles("/bucket/*.json", { hostMinIntervalMs: 1000 })).toHaveLength(4);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });

  test("a name that leads out of its folder is not followed", async () => {
    objects = {
      "a/../../private/x.json": post("x"),
      "a/./y.json": post("y"),
      "a/&#xD800;.json": post("half"),
      "a/z.json": post("z"),
    };
    expect(await titles("/bucket/a/*")).toEqual(["Post z"]);
    expect(asked.map(({ path }) => path)).toEqual([
      "/bucket?list-type=2&prefix=a/",
      "/bucket/a/z.json",
    ]);
    asked = [];
    expect((await failure("/bucket/a%2F..%2F..%2Fprivate%2Fx.json")).error).toContain("no address");
    expect(asked).toEqual([]);
  });

  test("a listing is as long as the protocol lets it be", async () => {
    for (let n = 0; n < 1001; n += 1) objects[`${n}.json`] = post(`${n}`);
    pageSize = 1001;
    expect((await failure("/bucket/*")).error).toBe(
      "the bucket could not be listed: more than 1000 at once",
    );
    objects = { [`${"k".repeat(1025)}.json`]: post("long"), "a.json": post("a") };
    expect(await titles("/bucket/*")).toEqual(["Post a"]);
  });

  test("a listing that is refused, or none, is said to be that", async () => {
    broken = new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    expect((await failure("/bucket/*.json")).error).toBe(
      "the bucket could not be listed: HTTP 403 (AccessDenied)",
    );
    broken = new Response("<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>");
    expect((await failure("/bucket/*.json")).error).toBe(
      "the bucket could not be listed: there is more, and no way to it",
    );
    broken = new Response("<title>Welcome</title>");
    expect((await failure("/bucket/*.json")).error).toBe(
      "the bucket could not be listed: the answer is no listing",
    );
  });
});

test("an address with a question is refused", async () => {
  expect((await failure("/bucket/a.json?versionId=7")).error).toContain("has no ?");
});

test.each(["/", "/bucket", "/bucket/", "/bucket/news/"])(
  "%s says how an address is written",
  async (path) => {
    const { error, retryable } = await failure(path);
    expect(error).toContain("https://<endpoint>/<bucket>/<key>");
    expect(retryable).toBe(false);
    expect(asked).toEqual([]);
  },
);
