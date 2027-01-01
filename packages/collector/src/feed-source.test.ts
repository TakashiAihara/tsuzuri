import { describe, expect, test } from "bun:test";
import { contentHash, type FetchedItem, type FetchState, type SourceContext } from "@tsuzuri/core";

import { feedSource } from "./feed-source.ts";

const EMPTY_STATE: FetchState = { etag: null, lastModified: null, contentHash: null };

function context(response: Response, state: Partial<FetchState> = {}): SourceContext {
  const requests: RequestInit[] = [];
  const ctx: SourceContext = {
    url: "https://example.com/feed.xml",
    config: {},
    state: { ...EMPTY_STATE, ...state },
    fetch: async (_url, init) => {
      requests.push(init ?? {});
      return response;
    },
    signal: AbortSignal.timeout(5000),
  };
  return Object.assign(ctx, { requests });
}

function xml(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/rss+xml", ...headers },
  });
}

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"
     xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Example</title>
    <item>
      <title>Hello</title>
      <link>https://example.com/posts/hello</link>
      <guid isPermaLink="false">tag:example.com,2026:hello</guid>
      <pubDate>Sat, 09 Aug 2026 03:04:05 GMT</pubDate>
      <dc:creator>Ada</dc:creator>
      <description>Short teaser</description>
      <content:encoded><![CDATA[<p>Full body with <a href="/next">a link</a>.</p>]]></content:encoded>
    </item>
  </channel>
</rss>`;

const ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Example</title>
  <entry>
    <title>Hello</title>
    <link href="https://example.com/posts/hello"/>
    <id>urn:uuid:1</id>
    <updated>2026-08-09T03:04:05Z</updated>
    <author><name>Ada</name></author>
    <content type="html">&lt;p&gt;Full body&lt;/p&gt;</content>
  </entry>
</feed>`;

const JSON_FEED = JSON.stringify({
  version: "https://jsonfeed.org/version/1.1",
  title: "Example",
  items: [
    {
      id: "1",
      url: "https://example.com/posts/hello",
      title: "Hello",
      date_published: "2026-08-09T03:04:05Z",
      author: { name: "Ada" },
      content_html: "<p>Full body</p>",
    },
  ],
});

describe("feedSource: parsing", () => {
  test("reads an RSS item including author and full content", async () => {
    const result = await feedSource.fetchItems(context(xml(RSS)));
    expect(result.status).toBe("fetched");
    if (result.status !== "fetched") return;

    const [item] = result.items;
    expect(item?.url).toBe("https://example.com/posts/hello");
    expect(item?.title).toBe("Hello");
    expect(item?.author).toBe("Ada");
    // content:encoded, not the short <description>. The parser truncates
    // descriptions at 250 chars by default, which would cut bodies in half.
    expect(item?.contentHtml).toContain("Full body");
    expect(item?.summary).toBe("Short teaser");
  });

  test("keeps the publisher's raw date instead of a pre-converted one", async () => {
    // Our own parser has to see the original so its guards can reject
    // implausible values rather than trusting an ISO string.
    const result = await feedSource.fetchItems(context(xml(RSS)));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]?.publishedAtRaw).toBe("Sat, 09 Aug 2026 03:04:05 GMT");
  });

  test("records a non-permalink guid without using it for identity", async () => {
    const result = await feedSource.fetchItems(context(xml(RSS)));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]?.guid).toBe("tag:example.com,2026:hello");
  });

  test("reads Atom entries", async () => {
    const result = await feedSource.fetchItems(context(xml(ATOM)));
    if (result.status !== "fetched") throw new Error("expected fetched");
    const [item] = result.items;
    expect(item?.url).toBe("https://example.com/posts/hello");
    expect(item?.author).toBe("Ada");
    expect(item?.publishedAtRaw).toBe("2026-08-09T03:04:05Z");
  });

  test("reads JSON Feed", async () => {
    const response = new Response(JSON_FEED, {
      status: 200,
      headers: { "content-type": "application/feed+json" },
    });
    const result = await feedSource.fetchItems(context(response));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]?.url).toBe("https://example.com/posts/hello");
  });

  test("resolves relative links, which some feeds have", async () => {
    const relative = RSS.replace("https://example.com/posts/hello<", "/posts/hello<");
    const result = await feedSource.fetchItems(context(xml(relative)));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items.map((item) => item.url)).toEqual(["https://example.com/posts/hello"]);
  });

  test("skips entries with no link rather than failing the whole feed", async () => {
    const broken = RSS.replace("<link>https://example.com/posts/hello</link>", "");
    const result = await feedSource.fetchItems(context(xml(broken)));
    expect(result.status).toBe("fetched");
    if (result.status !== "fetched") return;
    expect(result.items).toHaveLength(0);
  });
});

describe("feedSource: the picture of an entry", () => {
  async function imageOf(response: Response): Promise<string | null | undefined> {
    const result = await feedSource.fetchItems(context(response));
    if (result.status !== "fetched") throw new Error("expected fetched");
    return result.items[0]?.imageUrl;
  }
  const rssWith = (elements: string) => xml(RSS.replace("</item>", `${elements}</item>`));

  test.each([
    ["a thumbnail", '<media:thumbnail url="https://e.com/a.png?x=1&amp;y=2"/>'],
    [
      "the first of several thumbnails",
      '<media:thumbnail url="https://e.com/a.png?x=1&amp;y=2"/><media:thumbnail url="https://e.com/b.png"/>',
    ],
    [
      "a thumbnail in a group",
      '<media:group><media:thumbnail url="https://e.com/a.png?x=1&amp;y=2"/></media:group>',
    ],
    [
      "media content that is a picture, not the video beside it",
      '<media:content url="https://e.com/v.mp4" medium="video"/><media:content url="https://e.com/a.png?x=1&amp;y=2" medium="image"/>',
    ],
    [
      "an enclosure that is a picture, not the audio beside it",
      '<enclosure url="https://e.com/a.mp3" type="audio/mpeg"/><enclosure url="https://e.com/a.png?x=1&amp;y=2" type="image/png"/>',
    ],
    [
      "the next one when the first names no address",
      '<media:thumbnail url=""/><media:content url="https://e.com/a.png?x=1&amp;y=2" type="image/png"/>',
    ],
    [
      "the picture inside a video",
      '<media:content url="https://e.com/v.mp4" medium="video"><media:thumbnail url="https://e.com/a.png?x=1&amp;y=2"/></media:content>',
    ],
    [
      "episode art after an empty one",
      '<itunes:image/><itunes:image href="https://e.com/a.png?x=1&amp;y=2"/>',
    ],
    ["a podcast's episode art", '<itunes:image href="https://e.com/a.png?x=1&amp;y=2"/>'],
    [
      "the picture itself, not the thumbnail of it",
      '<media:thumbnail url="https://e.com/s.png" width="75"/><media:content url="https://e.com/a.png?x=1&amp;y=2" medium="image"/>',
    ],
    [
      "the widest of several sizes",
      '<media:content url="https://e.com/s.png" width="140" type="image/png"/><media:content url="https://e.com/a.png?x=1&amp;y=2" width="700" type="image/png"/><media:content url="https://e.com/m.png" width="460" type="image/png"/>',
    ],
    [
      "one that can be opened, not a wider one that cannot",
      '<media:content url="data:image/png;base64,AA" width="900" medium="image"/><media:content url="https://e.com/a.png?x=1&amp;y=2" width="300" medium="image"/>',
    ],
    [
      "the picture after the author's face",
      '<media:content url="https://1.gravatar.com/avatar/0a1b?s=96&amp;d=identicon" medium="image"/><media:content url="https://e.com/a.png?x=1&amp;y=2" medium="image"/>',
    ],
    [
      "the picture after the author's face, written without a scheme",
      '<media:content url="//1.gravatar.com/avatar/0a1b?s=96" medium="image"/><media:content url="https://e.com/a.png?x=1&amp;y=2" medium="image"/>',
    ],
  ])("takes %s", async (_name, elements) => {
    expect(await imageOf(rssWith(elements))).toBe("https://e.com/a.png?x=1&y=2");
  });

  test("reads it from Atom, where an enclosure is a link", async () => {
    const link = '<link rel="enclosure" type="image/png" href="https://e.com/a.png"/>';
    const result = await feedSource.fetchItems(context(xml(ATOM.replace("<id>", `${link}<id>`))));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]).toMatchObject({
      url: "https://example.com/posts/hello",
      imageUrl: "https://e.com/a.png",
    });
  });

  test("has none when the entry only shows one in its body", async () => {
    expect(await imageOf(xml(RSS.replace("Full body", '<img src="/pixel.gif">')))).toBeNull();
    expect(
      await imageOf(rssWith('<enclosure url="https://e.com/a.mp3" type="audio/mpeg"/>')),
    ).toBeNull();
    expect(
      await imageOf(rssWith('<media:thumbnail url="https://e.com/p.gif" width="1" height="1"/>')),
    ).toBeNull();
  });

  test("reads it from JSON Feed", async () => {
    const feed = JSON.parse(JSON_FEED);
    feed.items[0].image = "https://e.com/a.png";
    expect(
      await imageOf(
        new Response(JSON.stringify(feed), { headers: { "content-type": "application/json" } }),
      ),
    ).toBe("https://e.com/a.png");
  });
});

describe("feedSource: values as the feed writes them", () => {
  test("relative addresses are relative to where the feed really is", async () => {
    const response = xml(
      RSS.replace(/<link>https:\/\/example\.com\/[^<]+<\/link>/g, "<link>../p/1</link>"),
    );
    Object.defineProperty(response, "url", { value: "https://moved.example/blog/feed.xml" });
    const result = await feedSource.fetchItems(context(response));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]?.url).toBe("https://moved.example/p/1");
  });

  test("what looks like a number stays the text it is", async () => {
    const feed = RSS.replace("<title>Hello</title>", "<title>1.10</title>").replace(
      "tag:example.com,2026:hello",
      "007",
    );
    const result = await feedSource.fetchItems(context(xml(feed)));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]).toMatchObject({ title: "1.10", guid: "007" });
  });
});

describe("feedSource: a rule for the fields", () => {
  const ENTRY = `
    <item>
      <title>PR: Hello &amp;amp; List&lt;T&gt;</title>
      <link>https://ads.example/r?to=1</link>
      <guid isPermaLink="false">0042</guid>
      <pubDate>2026-08-09 12:04</pubDate>
      <description>&lt;p&gt;Tea &amp;amp; &lt;b&gt;more&lt;/b&gt;&lt;/p&gt;</description>
      <feedburner:origLink>https://example.com/a?x=1&amp;amp;y=2</feedburner:origLink>
      <category>first</category><category domain="d">second</category>
      <dc:creator>O&#39;Neil</dc:creator>
      <x:empty></x:empty>
    </item>`;
  const feedOf = (...entries: string[]) =>
    xml(`<rss version="2.0"><channel><title>t</title>${entries.join("")}</channel></rss>`);
  const run = (response: Response, fields: Record<string, unknown>) => {
    const config = feedSource.checkConfig?.({ fields }) ?? {};
    return feedSource.fetchItems({ ...context(response), config });
  };
  async function first(fields: Record<string, unknown>): Promise<FetchedItem | undefined> {
    const result = await run(feedOf(ENTRY), fields);
    if (result.status !== "fetched") throw new Error(JSON.stringify(result));
    return result.items[0];
  }

  test("only what it names is different", async () => {
    const plain = await feedSource.fetchItems(context(feedOf(ENTRY)));
    if (plain.status !== "fetched") throw new Error("expected fetched");
    const { delivered: said, ...before } = plain.items[0] as FetchedItem;
    const { delivered, ...after } = (await first({
      title: { replace: [{ pattern: "^PR: ", with: "" }] },
    })) as FetchedItem;
    expect(after).toEqual({ ...before, title: "Hello & List<T>" });
    // What the feed said is kept beside what the rule made of it.
    expect(delivered).toEqual(said);
    expect(delivered).toMatchObject({ title: "PR: Hello & List<T>", guid: "0042" });
  });

  test("any element of the entry can be taken, by the name it has there", async () => {
    expect(
      await first({
        url: "feedburner:origLink",
        author: "category[@domain = 'd']",
        image: { template: "https://img.example/{guid}.png" },
        publishedAt: { timezone: "Asia/Tokyo" },
      }),
    ).toMatchObject({
      url: "https://example.com/a?x=1&y=2",
      author: "second",
      imageUrl: "https://img.example/0042.png",
      publishedAtRaw: "2026-08-09T03:04:00.000Z",
    });
  });

  test("text is unescaped, a summary loses its markup, a body keeps it", async () => {
    expect(
      await first({ author: "dc:creator", summary: "description", content: "description" }),
    ).toMatchObject({
      author: "O'Neil",
      summary: "Tea & more",
      contentHtml: "<p>Tea &amp; <b>more</b></p>",
    });
  });

  test("an empty element is passed over for the next selector", async () => {
    expect((await first({ title: ["x:empty", "category"] }))?.title).toBe("first");
  });

  test("a rule that finds nothing to open is a failure, not a feed without entries", async () => {
    const entry = "<item><title>a</title><guid>urn:uuid:7</guid></item>";
    expect(await run(feedOf(entry), { url: "guid" })).toEqual({
      status: "failed",
      error: 'fields.url found nothing that can be opened, for example "urn:uuid:7"',
      retryable: true,
    });
  });

  test("a body written as elements is no body, since their order is lost", async () => {
    const entry = `<entry><title>a</title><link href="https://e.com/1"/>
      <content type="xhtml"><div>hello <b>big</b> world</div></content></entry>`;
    const feed = xml(`<feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>${entry}</feed>`);
    const result = await run(feed, { content: "content" });
    expect(result).toMatchObject({ items: [{ contentHtml: null }] });
  });

  test("an entry without a link is used when the rule makes one", async () => {
    const entry = "<item><title>a</title><id>7</id></item><item><title>b</title></item>";
    const result = await run(feedOf(entry), { url: { template: "https://e.com/{id}" } });
    if (result.status !== "fetched") throw new Error("expected fetched");
    // The second has no id, and without a URL it is no item.
    expect(result.items.map((item) => item.url)).toEqual(["https://e.com/7"]);
  });

  test("JSON Feed entries are asked the same way", async () => {
    const feed = JSON.parse(JSON_FEED);
    feed.items[0]._extra = { names: ["one", "two"], n: 3 };
    const response = new Response(JSON.stringify(feed), {
      headers: { "content-type": "application/feed+json" },
    });
    const result = await run(response, {
      title: "_extra/names[2]",
      author: { template: "{author/name} #{_extra/n}" },
    });
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.items[0]).toMatchObject({ title: "two", author: "Ada #3" });
  });

  test("a rule that finds no title anywhere fails the fetch instead of storing the items", async () => {
    expect(await run(feedOf(ENTRY, ENTRY), { title: "headline" })).toEqual({
      status: "failed",
      error: "fields.title (headline) found nothing in any of 2 rows",
      retryable: true,
    });
  });

  test("an empty feed is still no failure", async () => {
    expect(await run(feedOf(), { title: "headline" })).toMatchObject({
      status: "fetched",
      items: [],
    });
  });

  test("what is wrong with a rule is said when it is written, and fails a fetch without a request", async () => {
    expect(() => feedSource.checkConfig?.({ fields: { title: "a[" } })).toThrow(/fields\.title/);
    expect(() => feedSource.checkConfig?.({ rows: {} })).toThrow(/rows/);
    const ctx = context(feedOf(ENTRY));
    const result = await feedSource.fetchItems({ ...ctx, config: { fields: { title: "a[" } } });
    expect(result).toMatchObject({ status: "failed", retryable: false });
    expect((ctx as unknown as { requests: unknown[] }).requests).toEqual([]);
  });
});

describe("feedSource: change detection", () => {
  test("sends conditional headers when it has them", async () => {
    const ctx = context(xml(RSS), {
      etag: 'W/"abc"',
      lastModified: "Sat, 09 Aug 2026 00:00:00 GMT",
    });
    const captured: Headers[] = [];
    const spy: SourceContext = {
      ...ctx,
      fetch: async (_url, init) => {
        captured.push(new Headers(init?.headers));
        return xml(RSS);
      },
    };
    await feedSource.fetchItems(spy);
    expect(captured[0]?.get("If-None-Match")).toBe('W/"abc"');
    expect(captured[0]?.get("If-Modified-Since")).toBe("Sat, 09 Aug 2026 00:00:00 GMT");
  });

  test("treats 304 as unchanged", async () => {
    const result = await feedSource.fetchItems(context(new Response(null, { status: 304 })));
    expect(result).toEqual({ status: "unchanged", reason: "not-modified" });
  });

  test("treats an identical body as unchanged even when the server returns 200", async () => {
    // This is the case conditional GET does not cover: servers that ignore
    // If-None-Match, and CDNs that rewrite ETags so it never matches.
    const previous = contentHash(new TextEncoder().encode(RSS));
    const result = await feedSource.fetchItems(context(xml(RSS), { contentHash: previous }));
    expect(result).toEqual({ status: "unchanged", reason: "same-content-hash" });
  });

  test("returns the new validators so the next poll can use them", async () => {
    const response = xml(RSS, { etag: '"v2"', "last-modified": "Sat, 09 Aug 2026 03:04:05 GMT" });
    const result = await feedSource.fetchItems(context(response));
    if (result.status !== "fetched") throw new Error("expected fetched");
    expect(result.etag).toBe('"v2"');
    expect(result.lastModified).toBe("Sat, 09 Aug 2026 03:04:05 GMT");
  });
});

describe("feedSource: failures", () => {
  test("marks 404 as not retryable", async () => {
    const result = await feedSource.fetchItems(context(new Response("", { status: 404 })));
    expect(result).toEqual({ status: "failed", error: "HTTP 404", retryable: false });
  });

  test("lets go of an answer it does not read", async () => {
    let cancelled = 0;
    const body = new ReadableStream({
      cancel() {
        cancelled += 1;
      },
    });
    await feedSource.fetchItems(context(new Response(body, { status: 503 })));
    expect(cancelled).toBe(1);
  });

  test("marks 503 and 429 as retryable", async () => {
    for (const status of [503, 429]) {
      const result = await feedSource.fetchItems(context(new Response("", { status })));
      expect(result).toMatchObject({ status: "failed", retryable: true });
    }
  });

  test("reports a network error instead of throwing", async () => {
    const ctx: SourceContext = {
      url: "https://example.com/feed.xml",
      config: {},
      state: EMPTY_STATE,
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
      signal: AbortSignal.timeout(5000),
    };
    const result = await feedSource.fetchItems(ctx);
    expect(result).toEqual({ status: "failed", error: "ECONNREFUSED", retryable: true });
  });

  test("reports unparseable markup as a failure", async () => {
    const result = await feedSource.fetchItems(context(xml("this is not a feed at all")));
    expect(result.status).toBe("failed");
  });
});
