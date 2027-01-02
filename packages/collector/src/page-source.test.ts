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
       srcset="b.png, b2.png 2x"><script>bad()</script></p></div>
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
        'srcset="https://example.com/news/b.png, https://example.com/news/b2.png 2x"></p></div>',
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

  test("a page nested deeper than browsers go is read as flat from there on", async () => {
    const nested = (depth: number) =>
      `${"<div>".repeat(depth)}<ul id="news"><li><a href="/1"><h2>x</h2></a>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", title: ".//h2" } };
    expect(await items(nested(400), rule)).toHaveLength(1);
    const whole = { rows: { type: "xpath", each: "//body" }, fields: { url: ".//a", title: "." } };
    const [item] = await items(nested(20_000), {
      ...whole,
      fields: { ...whole.fields, content: "." },
    });
    expect(item).toMatchObject({ url: "https://example.com/1", title: "x" });
  });

  test("several selected at once come in the order they are on the page", async () => {
    const page = `<ul id="news"><li><a href="/1">x</a><div><p>one</p></div><h3>two</h3></ul>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", title: ".//h3 | .//p" } };
    expect((await items(page, rule))[0]?.title).toBe("one");
  });

  test("lines and blocks are words apart", async () => {
    const page = `<ul id="news"><li><a href="/1">A<br>B</a><p>One.</p><p>T<b>w</b>o.</p></ul>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", title: ".//a", summary: "." } };
    expect((await items(page, rule))[0]).toMatchObject({ title: "A B", summary: "A B One. Two." });
  });

  test("the header says the encoding, then the page, comments aside", async () => {
    const page = (head: string) => `${head}<ul id="news"><li><a href="/1">日本</a></ul>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", title: ".//a" } };
    const title = async (body: string, type: string) => {
      const response = new Response(body, { headers: { "content-type": type } });
      const result = await pageSource.fetchItems(context(response, rule));
      return result.status === "fetched" ? result.items[0]?.title : result;
    };
    const wrong = '<meta charset="Shift_JIS">';
    expect(await title(page(wrong), "text/html; charset=utf-8")).toBe("日本");
    expect(await title(page(`<!-- ${wrong} -->`), "text/html")).toBe("日本");
  });

  test.each([
    ['<img src="/a.png" data-lazy="true">', "https://example.com/a.png"],
    ['<img src="/a.png" data-src="data:image/gif;base64,AA">', "https://example.com/a.png"],
    ['<img src="/a.png" data-src="DATA:image/gif;base64,AA">', "https://example.com/a.png"],
    ['<img src="/blank.gif" data-srcset="/a.png 1x, /b.png 2x">', "https://example.com/a.png"],
    ['<img srcset="/w_1,h_2/a.png 1x,/b.png 2x">', "https://example.com/w_1,h_2/a.png"],
    ['<img src="/a.png" data-srcset="data:image/gif;base64,AA 1x">', "https://example.com/a.png"],
    ['<img srcset="data:image/gif;base64,AA, /b.png 2x">', "https://example.com/b.png"],
    ['<img srcset="data:image/gif;base64,AA , /b.png 2x">', "https://example.com/b.png"],
    ["<span>https://img.example/a.png</span>", "https://img.example/a.png"],
    ["<span>a picture</span>", null],
  ])("the picture in %s", async (inside, image) => {
    const page = `<ul id="news"><li><a href="/1">x</a><p>${inside}</p></ul>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", image: "p/*" } };
    expect((await items(page, rule))[0]?.imageUrl).toBe(image as string);
  });

  test("a text that is selected itself is an address only if it reads like one", async () => {
    const page = `<ul id="news"><li><a href="/1">x</a><p>https://img.example/a.png</p><li><a href="/2">x</a><p>a picture</p></ul>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", image: "p/text()" } };
    expect((await items(page, rule)).map(({ imageUrl }) => imageUrl)).toEqual([
      "https://img.example/a.png",
      null,
    ]);
  });

  test("a body has what the page shows late in its place", async () => {
    const page = `<ul id="news"><li><a href="/1">x</a><p><img src="/blank.gif"
      srcset="/blank.gif 1x" data-srcset="/a.png 1x,/b.png 2x"><iframe data-src="/v"></iframe></p></ul>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", content: "p" } };
    expect((await items(page, rule))[0]?.contentHtml).toBe(
      '<p><img src="https://example.com/a.png" ' +
        'srcset="https://example.com/a.png 1x, https://example.com/b.png 2x">' +
        '<iframe src="https://example.com/v"></iframe></p>',
    );
  });

  test("a placeholder that is to be shown late takes the place of nothing", async () => {
    const inline = "data:image/gif;base64,AA";
    const page = `<ul id="news"><li><a href="/1">x</a><p><img src="/a.png" srcset="/b.png 2x"
      data-srcset="${inline} 1x"><img data-srcset="${inline} 1x, /c.png 2x">
      <img src="${inline}" srcset="${inline} 1x" data-src="/d.png"></p></ul>`;
    const rule = { rows: RULE.rows, fields: { url: ".//a", content: "p" } };
    expect((await items(page, rule))[0]?.contentHtml).toBe(
      '<p><img src="https://example.com/a.png" srcset="https://example.com/b.png 2x">' +
        '<img srcset="https://example.com/c.png 2x" src="https://example.com/c.png">\n      ' +
        '<img src="https://example.com/d.png"></p>',
    );
  });

  test("articles without a page of their own get an address made of their heading", async () => {
    const page = "<h2>C# 13</h2><p>x</p><h2>C# 12</h2>";
    const rule = {
      rows: { type: "xpath", each: "//h2" },
      fields: { url: { template: "https://example.com/log?v={.}" }, title: "." },
    };
    expect((await items(page, rule)).map((item) => item.url)).toEqual([
      "https://example.com/log?v=C%23%2013",
      "https://example.com/log?v=C%23%2012",
    ]);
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
    expect(await failure(`${PAGE}${" ".repeat(10_000_000)}`)).toMatch(/larger than 10000000 bytes/);
  });

  test("rows that lead to one page by several addresses are as well", async () => {
    const rows = ["a", "b"].map((from) => `<li><a href="1.html?utm_source=${from}">x</a>`);
    const rule = { rows: RULE.rows, fields: { url: ".//a" } };
    expect(await failure(`<ul id="news">${rows.join("")}</ul>`, rule)).toContain("the same page");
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
      "the same, as a browser copies it",
      { rows: RULE.rows, fields: { url: ".//a", title: "/html/body/h2" } },
      /"\/html\/body\/h2" starts.*write one without the first slash.*"\(\/html\/body\/h2\)"/,
    ],
    [
      "the same inside a function",
      { rows: RULE.rows, fields: { url: ".//a", title: "normalize-space(//h2)" } },
      /"\/\/h2" starts from the top/,
    ],
    [
      "the same as an alternative",
      { rows: RULE.rows, fields: { url: ".//a", title: ".//h3 | //h2" } },
      /"\/\/h2" starts from the top/,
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

  test("asking the whole page for every row takes no longer than asking it once", async () => {
    const rows = Array.from({ length: 3000 }, (_, n) => `<li><a href="/${n}">x</a><h2>${n}</h2>`);
    const rule = { rows: RULE.rows, fields: { url: ".//a", author: "(//h2)[last()]" } };
    const found = await items(`<ul id="news">${rows.join("")}</ul>`, rule);
    expect(found).toHaveLength(3000);
    expect(found[0]?.author).toBe("2999");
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
      error: "https://example.com/robots.txt does not allow tsuzuri to fetch /news/index.html",
      retryable: false,
    });
  });
});
