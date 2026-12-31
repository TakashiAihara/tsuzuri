import { describe, expect, test } from "bun:test";
import type { FetchResult, SourceContext, SourceRequestInit } from "@tsuzuri/core";

import { RobotsDisallowedError } from "./fetcher.ts";
import { pageSource } from "./page-source.ts";

const URL_LIST = "https://example.com/news/index.html";

function context(
  response: Response | (() => Promise<Response>),
  config: Record<string, unknown>,
): SourceContext & { requests: SourceRequestInit[] } {
  const requests: SourceRequestInit[] = [];
  return {
    url: URL_LIST,
    config,
    state: { etag: null, lastModified: null, contentHash: null },
    fetch: async (_url, init) => {
      requests.push(init ?? {});
      return typeof response === "function" ? response() : response;
    },
    signal: AbortSignal.timeout(5000),
    requests,
  };
}

const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { "content-type": "text/html", ...headers } });

const RULE = {
  rows: { type: "xpath", each: "//ul[@id='news']/li" },
  fields: {
    url: ".//a",
    title: ".//h2",
    image: ".//img",
    publishedAt: { from: ".//time", timezone: "Asia/Tokyo" },
    summary: "p",
    content: ["div[@class='body']"],
  },
};

const PAGE = `<!doctype html><html><head><title>Example News</title></head><body>
<ul id=news>
  <li><a href="1.html?utm_source=top"><h2> First
     one</h2></a><img src="data:image/gif;base64,AA" data-src="/img/1.png"><time>2026.12.30</time>
     <p>Short <b>one</b><script>x()</script></p>
     <div class="body"><p onclick="x()">Body <a href="2.html">two</a><img src="/blank.gif" data-original="b.png"
       srcset="b.png 1x, b2.png 2x"><script>bad()</script></p></div>
  <li><a href="/2.html"><h2>Second</h2></a><time datetime="2026-12-31T10:00:00+09:00">3 hours ago</time>
</ul></body></html>`;

function run(body: string, rule: Record<string, unknown> = RULE): Promise<FetchResult> {
  return pageSource.fetchItems(context(html(body), pageSource.checkConfig?.(rule) ?? {}));
}

async function items(body: string, rule?: Record<string, unknown>) {
  const result = await run(body, rule);
  if (result.status !== "fetched") throw new Error(JSON.stringify(result));
  return result.items;
}

async function failure(body: string, rule?: Record<string, unknown>): Promise<string> {
  const result = await run(body, rule);
  if (result.status !== "failed") throw new Error(JSON.stringify(result));
  expect(result.retryable).toBe(true);
  return result.error;
}

describe("a page with an XPath rule", () => {
  test("each row becomes an item, with addresses that work away from the page", async () => {
    const [first, second] = await items(PAGE);
    const { delivered, ...rest } = first ?? {};
    expect(rest).toEqual({
      url: "https://example.com/news/1.html",
      title: "First one",
      author: null,
      guid: null,
      publishedAtRaw: "2026-12-29T15:00:00.000Z",
      summary: "Short one",
      imageUrl: "https://example.com/img/1.png",
      contentHtml:
        '<div class="body"><p>Body <a href="https://example.com/news/2.html">two</a>' +
        '<img src="https://example.com/news/b.png" ' +
        'srcset="https://example.com/news/b.png 1x, https://example.com/news/b2.png 2x"></p></div>',
    });
    expect((delivered as { html: string }).html).toStartWith(
      '<li><a href="1.html?utm_source=top">',
    );
    expect(second).toMatchObject({
      url: "https://example.com/2.html",
      title: "Second",
      // The time says when it was in an attribute, and only roughly in words.
      publishedAtRaw: "2026-12-31T01:00:00.000Z",
      imageUrl: null,
      contentHtml: null,
    });
  });

  test("addresses are relative to the page's own base, and to where a redirect led", async () => {
    const rule = { rows: RULE.rows, fields: { url: ".//a/@href" } };
    const page = `<base href="/other/"><ul id="news"><li><a href="1">x</a></ul>`;
    expect((await items(page, rule))[0]?.url).toBe("https://example.com/other/1");

    const moved = html(`<ul id="news"><li><a href="1">x</a></ul>`);
    Object.defineProperty(moved, "url", { value: "https://moved.example/list/" });
    const result = await pageSource.fetchItems(context(moved, rule));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]?.url).toBe("https://moved.example/list/1");
  });

  test("a path copied from a browser fits, with the elements it adds and names in capitals", async () => {
    const page = `<table><tr><td><a href="/1">One</a></table>`;
    const rule = {
      rows: { type: "xpath", each: "/HTML/body/table/tbody/tr" },
      fields: { url: "td[1]/a/@href", title: { template: "{td[1]/a} ({count(td)})" } },
    };
    expect((await items(page, rule))[0]).toMatchObject({
      url: "https://example.com/1",
      title: "One (1)",
    });
  });

  test("a row can be the link itself, or the attribute", async () => {
    const page = `<a class="x" href="/1">One</a><a class="x" href="/2">Two</a>`;
    const each = (path: string, fields: object) => ({
      rows: { type: "xpath", each: path },
      fields,
    });
    expect(
      (await items(page, each("//a[@class='x']", { url: "self::a", title: "." }))).map((i) => [
        i.url,
        i.title,
      ]),
    ).toEqual([
      ["https://example.com/1", "One"],
      ["https://example.com/2", "Two"],
    ]);
    expect((await items(page, each("//a/@href", { url: "." }))).map((i) => i.url)).toEqual([
      "https://example.com/1",
      "https://example.com/2",
    ]);
  });

  test("a text in the body field is shown as the text it is", async () => {
    const page = `<ul id="news"><li title="a <b> & c"><a href="/1">x</a></ul>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", content: "@title" } };
    expect((await items(page, rule))[0]?.contentHtml).toBe("a &lt;b&gt; &amp; c");
  });

  test("the page is read in the encoding it declares", async () => {
    // "日本" in Shift_JIS.
    const bytes = new Uint8Array([
      ...new TextEncoder().encode(`<meta charset="Shift_JIS"><ul id="news"><li><a href="/1">`),
      ...[0x93, 0xfa, 0x96, 0x7b],
      ...new TextEncoder().encode("</a></ul>"),
    ]);
    const rule = { rows: RULE.rows, fields: { url: ".//a", title: ".//a" } };
    const result = await pageSource.fetchItems(context(new Response(bytes), rule));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]?.title).toBe("日本");
  });

  test("a deeply nested page is no problem", async () => {
    const depth = 3000;
    const page = `${"<div>".repeat(depth)}<ul id="news"><li><a href="/1"><h2>x</h2></a>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", title: ".//h2" } };
    expect(await items(page, rule)).toHaveLength(1);
  });
});

describe("a rule that does not fit", () => {
  test("no rows is a failure that names the page, unless the rule allows it", async () => {
    const page = "<title>Just a moment...</title><p>hello</p>";
    expect(await failure(page)).toBe(
      `rows.each (//ul[@id='news']/li) found nothing on the page, whose title is "Just a moment..."`,
    );
    const allowed = { ...RULE, rows: { ...RULE.rows, allowEmpty: true } };
    expect(await items(page, allowed)).toEqual([]);
  });

  test("rows without what the rule promises are a failure", async () => {
    const row = (inside: string) => `<ul id="news"><li>${inside}</ul>`;
    expect(await failure(row("<h2>x</h2>"))).toMatch(/^fields\.url \(\.\/\/a\) found nothing/);
    expect(await failure(row('<a href="/1">x</a>'))).toMatch(/^fields\.title/);
    expect(await failure(row('<a href="/1"><h2>x</h2></a><time>Dec 30</time>'))).toMatch(
      /no date that can be read, for example "Dec 30"/,
    );
    expect(await failure(row('<a href="javascript:void(0)"><h2>x</h2></a><time>2026-12-30'))).toBe(
      'fields.url found nothing that can be opened, for example "javascript:void(0)"',
    );
  });

  test("a document too large to be a list is not read", async () => {
    expect(await failure(`${PAGE}${" ".repeat(10_000_000)}`)).toMatch(/more than 10000000/);
  });

  test("one row among others that has no link is left out", async () => {
    const page = `<ul id="news"><li>Advertisement<li><a href="/1">x</a></ul>`;
    expect(await items(page, { rows: RULE.rows, fields: { url: ".//a" } })).toHaveLength(1);
  });

  test.each([
    ["no rows said", { fields: { url: "a" } }, /rows/],
    ["no way to a URL", { rows: RULE.rows, fields: { title: "h2" } }, /fields\.url: an article/],
    [
      "a field that only changes something",
      {
        rows: RULE.rows,
        fields: { url: ".//a", title: { replace: [{ pattern: "a", with: "" }] } },
      },
      /fields\.title: needs from or template/,
    ],
    [
      "a field looked for on the whole page",
      { rows: RULE.rows, fields: { url: ".//a", title: "//h2" } },
      /fields\.title: "\/\/h2" starts from the top.*"\.\/\/h2"/,
    ],
    [
      "rows that are a value",
      { rows: { type: "xpath", each: "count(//li)" }, fields: { url: "a" } },
      /rows\.each.*has to select/,
    ],
    ["a kind of rows there is not", { rows: { type: "css" }, fields: { url: "a" } }, /rows\.type/],
  ])("is refused when it is written with %s", (_name, rule, message) => {
    expect(() => pageSource.checkConfig?.(rule)).toThrow(message);
  });

  test("the whole page can still be meant", async () => {
    const rule = { rows: RULE.rows, fields: { url: ".//a", author: "(//title)[1]" } };
    expect((await items(PAGE, rule)).map((item) => item.author)).toEqual([
      "Example News",
      "Example News",
    ]);
  });
});

describe("fetching a page", () => {
  test("asks for HTML, and for robots.txt only what the rule says", async () => {
    const plain = context(html(PAGE), RULE);
    await pageSource.fetchItems(plain);
    expect(new Headers(plain.requests[0]?.headers).get("accept")).toStartWith("text/html");
    // Left out, the pipeline decides, and it asks for everything but feeds.
    expect(plain.requests[0]).not.toHaveProperty("robots");

    const ignoring = context(html(PAGE), { ...RULE, fetch: { robots: "ignore" } });
    await pageSource.fetchItems(ignoring);
    expect(ignoring.requests[0]?.robots).toBe(false);
  });

  test("a site that says no is asked less often than one that fails", async () => {
    const refused = context(async () => {
      throw new RobotsDisallowedError(URL_LIST, "tsuzuri");
    }, RULE);
    expect(await pageSource.fetchItems(refused)).toEqual({
      status: "failed",
      error:
        "https://example.com/robots.txt does not allow tsuzuri to fetch /news/index.html; see fetch.robots in docs/rules.md",
      retryable: false,
    });
  });
});

/** What the WordPress API answers, cut short. */
const POSTS = {
  posts: [
    {
      id: 1,
      link: "/2026/12/first/",
      date_gmt: "2026-12-30T01:00:00",
      title: { rendered: "Q&#038;A: <em>is</em>&nbsp;it?" },
      excerpt: { rendered: "<p>Short <b>one</b></p>" },
      content: { rendered: "<p>Long one</p>" },
      images: [{ src: "" }, { src: "/a.png" }],
      author: null,
    },
    { id: 2, link: "https://example.com/second", title: { rendered: "Second" } },
  ],
};

const JSON_RULE = {
  rows: { type: "json", each: "posts[*]" },
  fields: {
    url: "link",
    title: "title.rendered",
    author: "author",
    publishedAt: "date_gmt",
    summary: "excerpt.rendered",
    content: "content.rendered",
    image: "images[*].src",
  },
};

describe("an API with a JSON rule", () => {
  const json = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

  test("each row becomes an item, and is what is kept of it", async () => {
    const [first, second] = await items(json(POSTS), JSON_RULE);
    const { delivered, ...rest } = first ?? {};
    expect(rest).toEqual({
      url: "https://example.com/2026/12/first/",
      title: "Q&A: <em>is</em> it?",
      author: null,
      guid: null,
      publishedAtRaw: "2026-12-30T01:00:00.000Z",
      summary: "Short one",
      contentHtml: "<p>Long one</p>",
      imageUrl: "https://example.com/a.png",
    });
    expect(delivered).toMatchObject({
      link: "/2026/12/first/",
      images: [{ src: "" }, { src: "/a.png" }],
    });
    expect(second).toMatchObject({ url: "https://example.com/second", title: "Second" });
  });

  test("a URL made of a long id has all its digits", async () => {
    const [item] = await items('[{"id": 1234567890123456789, "t": "x"}]', {
      rows: { type: "json", each: "[*]" },
      fields: { url: { template: "/works/{id}" }, title: "t" },
    });
    expect(item?.url).toBe("https://example.com/works/1234567890123456789");
  });

  test("the values of an object can be the rows", async () => {
    const found = await items('{"b1": {"u": "/1"}, "b2": {"u": "/2"}}', {
      rows: { type: "json", each: "$.*" },
      fields: { url: "u" },
    });
    expect(found.map((item) => item.url)).toEqual([
      "https://example.com/1",
      "https://example.com/2",
    ]);
  });

  test("an answer that changed says what it is now", async () => {
    expect(await failure('{"error": {"code": 1}, "status": "no"}', JSON_RULE)).toBe(
      "rows.each (posts[*]) found nothing in an object with error, status",
    );
    expect(await failure('{"posts": []}', JSON_RULE)).toContain("found nothing");
    const allowing = { ...JSON_RULE, rows: { ...JSON_RULE.rows, allowEmpty: true } };
    expect(await items('{"posts": []}', allowing)).toEqual([]);
    // Allowed to be empty, not to be gone.
    expect(await failure('{"error": "quota"}', allowing)).toContain("an object with error");
    expect(await failure("<html>Sign in</html>", allowing)).toBe(
      'the answer is not JSON; it starts with "<html>Sign in</html>"',
    );
  });

  test("a forgotten [*] is named", async () => {
    const rule = { ...JSON_RULE, rows: { type: "json", each: "posts" } };
    expect(await failure(json(POSTS), rule)).toBe(
      "rows.each (posts) is a list; write posts[*] for its rows",
    );
  });

  test("a field is asked of the row, not of the document", () => {
    const rule = { ...JSON_RULE, fields: { url: "$.posts[*].link" } };
    expect(() => pageSource.checkConfig?.(rule)).toThrow('write "posts[*].link"');
  });

  test("asks for JSON, and passes on what the rule adds", async () => {
    const fetch = { headers: { "accept-language": "ja" }, query: { per_page: "20" } };
    const ctx = context(new Response(json(POSTS)), { ...JSON_RULE, fetch });
    await pageSource.fetchItems(ctx);
    expect(new Headers(ctx.requests[0]?.headers).get("accept")).toStartWith("application/json");
    expect(ctx.requests[0]?.additions).toMatchObject(fetch);
  });
});
