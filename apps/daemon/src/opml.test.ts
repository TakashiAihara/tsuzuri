import { describe, expect, test } from "bun:test";

import type { Subscription } from "@tsuzuri/core";

import { parseOpml, renderOpml } from "./opml.ts";

describe("parseOpml", () => {
  test("reads a flat export", () => {
    const xml = `<?xml version="1.0"?>
      <opml version="1.0"><body>
        <outline text="Example" type="rss" xmlUrl="https://example.com/feed.xml"
                 htmlUrl="https://example.com/"/>
      </body></opml>`;
    expect(parseOpml(xml)).toEqual([
      {
        title: "Example",
        xmlUrl: "https://example.com/feed.xml",
        htmlUrl: "https://example.com/",
        labels: [],
      },
    ]);
  });

  test("descends into folders", () => {
    const xml = `<?xml version="1.0"?>
      <opml><body>
        <outline text="Tech">
          <outline text="A" xmlUrl="https://a.example/feed"/>
          <outline text="Nested">
            <outline text="B" xmlUrl="https://b.example/feed"/>
          </outline>
        </outline>
      </body></opml>`;
    expect(parseOpml(xml).map((o) => o.xmlUrl)).toEqual([
      "https://a.example/feed",
      "https://b.example/feed",
    ]);
  });

  test("a feed is labelled with every folder above it", () => {
    const xml = `<opml><body>
        <outline text="Tech">
          <outline text="A" xmlUrl="https://a.example/feed"/>
          <outline text="Languages">
            <outline text="B" xmlUrl="https://b.example/feed"/>
          </outline>
        </outline>
        <outline text="C" xmlUrl="https://c.example/feed"/>
      </body></opml>`;
    expect(parseOpml(xml).map((o) => [o.xmlUrl, o.labels])).toEqual([
      ["https://a.example/feed", ["Tech"]],
      ["https://b.example/feed", ["Languages", "Tech"]],
      ["https://c.example/feed", []],
    ]);
  });

  test("a feed listed in several folders is one feed with all their labels", () => {
    const xml = `<opml><body>
        <outline text="News"><outline text="A" xmlUrl="https://a.example/feed"/></outline>
        <outline text="Daily">
          <outline text="A" xmlUrl=" https://a.example/feed " htmlUrl="https://a.example/"/>
        </outline>
        <outline text="A" xmlUrl="https://a.example/feed"/>
      </body></opml>`;
    expect(parseOpml(xml)).toEqual([
      {
        title: "A",
        xmlUrl: "https://a.example/feed",
        htmlUrl: "https://a.example/",
        labels: ["Daily", "News"],
      },
    ]);
  });

  test("a folder's title wins over its text, and a nameless one gives no label", () => {
    const xml = `<opml><body>
        <outline text="short" title="Full name">
          <outline><outline text="A" xmlUrl="https://a.example/feed"/></outline>
        </outline>
      </body></opml>`;
    expect(parseOpml(xml).map((o) => o.labels)).toEqual([["Full name"]]);
  });

  test("something nested in a feed is not labelled with that feed's name", () => {
    const xml = `<opml><body>
        <outline text="Parent" xmlUrl="https://p.example/feed">
          <outline text="Child" xmlUrl="https://c.example/feed"/>
        </outline>
      </body></opml>`;
    expect(parseOpml(xml).map((o) => o.labels)).toEqual([[], []]);
  });

  test("decodes numeric character references, and escaped ones only once", () => {
    const xml = `<opml><body>
        <outline text="Q&#38;A&#39;s &amp;#39; &amp;lt;">
          <outline text="&#12354;&#x3044;" xmlUrl="https://a.example/?x=1&#38;y=2"/>
        </outline>
      </body></opml>`;
    expect(parseOpml(xml)).toEqual([
      {
        title: "あい",
        xmlUrl: "https://a.example/?x=1&y=2",
        htmlUrl: null,
        labels: ["Q&A's &#39; &lt;"],
      },
    ]);
  });

  test("a name that only repeats the URL is no title", () => {
    const xml = `<opml><body><outline text="https://a.example/feed" xmlUrl="https://a.example/feed"/></body></opml>`;
    expect(parseOpml(xml)[0]?.title).toBeNull();
    const named = `<opml><body><outline title="https://a.example/feed" text="Real name" xmlUrl="https://a.example/feed"/></body></opml>`;
    expect(parseOpml(named)[0]?.title).toBe("Real name");
  });

  test("handles a single outline as well as many", () => {
    // fast-xml-parser collapses a one-element list to an object unless told
    // otherwise, which used to make single-feed exports parse to nothing.
    const one = `<opml><body><outline xmlUrl="https://a.example/feed"/></body></opml>`;
    expect(parseOpml(one)).toHaveLength(1);
  });

  test("ignores folder outlines that carry no feed URL", () => {
    const xml = `<opml><body><outline text="Empty folder"/></body></opml>`;
    expect(parseOpml(xml)).toEqual([]);
  });

  test("drops duplicate feed URLs", () => {
    const xml = `<opml><body>
        <outline text="A" xmlUrl="https://a.example/feed"/>
        <outline text="A again" xmlUrl="https://a.example/feed"/>
      </body></opml>`;
    expect(parseOpml(xml)).toHaveLength(1);
  });

  test("prefers title over text but falls back", () => {
    const xml = `<opml><body>
        <outline text="text value" title="title value" xmlUrl="https://a.example/feed"/>
        <outline text="text only" xmlUrl="https://b.example/feed"/>
      </body></opml>`;
    expect(parseOpml(xml).map((o) => o.title)).toEqual(["title value", "text only"]);
  });

  test("returns empty for input that is not OPML", () => {
    expect(parseOpml("<html><body>nope</body></html>")).toEqual([]);
    expect(parseOpml("")).toEqual([]);
  });
});

describe("renderOpml", () => {
  const subscription = (extra: Partial<Subscription>): Subscription => ({
    id: "s",
    userId: "u",
    kind: "feed",
    url: "https://a.example/feed",
    config: {},
    title: "A",
    siteUrl: null,
    fetchIntervalSeconds: 3600,
    disabled: false,
    labels: [],
    createdAt: new Date(0),
    ...extra,
  });

  test("is one folder per label, a feed repeated in each, the rest at the top", () => {
    const xml = renderOpml([
      subscription({ labels: ["Daily", "News"], siteUrl: "https://a.example/" }),
      subscription({ url: "https://b.example/feed", title: null }),
      subscription({ url: "https://c.example/feed", title: "C", labels: ["News"] }),
    ]);
    const A =
      '<outline type="rss" text="A" title="A" xmlUrl="https://a.example/feed" htmlUrl="https://a.example/"/>';
    expect(xml).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>tsuzuri subscriptions</title></head>
  <body>
    <outline text="Daily" title="Daily">
      ${A}
    </outline>
    <outline text="News" title="News">
      ${A}
      <outline type="rss" text="C" title="C" xmlUrl="https://c.example/feed"/>
    </outline>
    <outline type="rss" text="https://b.example/feed" title="https://b.example/feed" xmlUrl="https://b.example/feed"/>
  </body>
</opml>
`);
  });

  test("reads back as what was written, whatever the names hold", () => {
    const written = [
      subscription({
        url: "https://a.example/feed?a=1&b=2",
        title: `Q&A <"quoted"> it's`,
        siteUrl: "https://a.example/?x=1&y=2",
        labels: ["R&D", `a "b" <c>`, "技術 ブログ"].sort(),
      }),
      subscription({ url: "https://b.example/feed", title: "&amp; and &#39; literally" }),
      subscription({ url: "https://c.example/feed", title: null }),
    ];
    expect(parseOpml(renderOpml(written))).toEqual(
      expect.arrayContaining(
        written.map((s) => ({
          title: s.title,
          xmlUrl: s.url,
          htmlUrl: s.siteUrl,
          labels: s.labels,
        })),
      ),
    );
  });

  test("drops characters XML cannot hold instead of writing an unreadable file", () => {
    const xml = renderOpml([subscription({ title: "a\u0000b\u001fc\nd\ud800" })]);
    expect(xml).toContain('title="abc d\ufffd"');
  });

  test("leaves out subscriptions that are not feeds", () => {
    const xml = renderOpml([
      subscription({ kind: "rule", url: "https://page.example/" }),
      subscription({ kind: "external", url: "https://rsshub.example/x" }),
    ]);
    expect(xml).not.toContain("page.example");
    expect(xml).toContain("rsshub.example");
  });
});
