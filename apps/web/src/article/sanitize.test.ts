import { describe, expect, test } from "bun:test";
import type { WindowLike } from "dompurify";
import { JSDOM } from "jsdom";

import { createSanitizer } from "./sanitize.ts";

const { article, snippet } = createSanitizer(new JSDOM("").window as unknown as WindowLike);

describe("an article's body", () => {
  test("cannot run anything", () => {
    for (const html of [
      "<script>alert(1)</script>",
      '<img src="x" onerror="alert(1)">',
      '<a href="javascript:alert(1)">x</a>',
      '<svg><animate onbegin="alert(1)" attributeName="x"/></svg>',
      '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
      '<form action="/rebuild"><button>x</button></form>',
      '<math><mtext></form><form><mglyph><style></math><img src onerror="alert(1)">',
      '<base href="https://evil.example/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    ]) {
      const clean = article(`<p>kept</p>${html}`);
      expect(clean).toContain("kept");
      expect(clean).not.toMatch(/script|onerror|onbegin|<form|<button|<iframe|<base|<meta|evil/i);
    }
  });

  test("cannot restyle the page or claim its ids", () => {
    const clean = article(
      '<style>body{display:none}</style><p style="position:fixed" class="sidebar" id="root">x</p>',
    );
    expect(clean).toBe("<p>x</p>");
  });

  test("keeps what makes it readable", () => {
    const html =
      '<h2>T</h2><p>a <strong>b</strong></p><ul><li>c</li></ul><pre><code>d</code></pre><blockquote>e</blockquote><table><tbody><tr><td colspan="2">f</td></tr></tbody></table><figure><figcaption>g</figcaption></figure><p><ruby>綴<rt>つづ</rt></ruby>り</p>';
    expect(article(html)).toBe(html);
  });

  test("opens links in a new tab, and drops ones that lead nowhere here", () => {
    const link = article('<a href="https://e.example/a">x</a>');
    expect(link).toContain('href="https://e.example/a"');
    expect(link).toContain('target="_blank"');
    expect(link).toContain('rel="noopener noreferrer"');
    expect(article('<a href="#note-1">1</a>')).not.toContain("href");
  });

  test("shows a picture whose address waits for a script", () => {
    expect(
      article('<img src="data:image/gif;base64,R0lGOD" data-src="https://c.example/a.jpg">'),
    ).toContain('src="https://c.example/a.jpg"');
    expect(
      article('<img src="https://c.example/real.jpg" data-src="https://c.example/other.jpg">'),
    ).toContain('src="https://c.example/real.jpg"');
  });

  test("replaces an embedded video by a link to it", () => {
    const clean = article('<iframe src="//www.video.example/embed/1"></iframe>');
    expect(clean).toContain('href="https://www.video.example/embed/1"');
    expect(clean).toContain("www.video.example");
    expect(clean).not.toContain("<iframe");
  });
});

test("a snippet keeps the marked words and nothing else", () => {
  expect(snippet('a <span class="keyword">機械</span> <b>x</b><img src=x onerror=alert(1)>')).toBe(
    'a <span class="keyword">機械</span> x',
  );
});

test("an article says nothing about how the page works", () => {
  const clean = article(
    '<p role="dialog" tabindex="0" accesskey="j" hidden inert popover="auto">x</p><hr width="5000"><canvas width="5000"></canvas>',
  );
  expect(clean).toBe("<p>x</p><hr>");
});

test("a picture that a script would have loaded shows from an address on the web only", () => {
  const src = (lazy: string) =>
    article(`<img src="data:image/gif;base64,AA" data-src="${lazy}">`).match(/src="([^"]*)"/)?.[1];
  expect(src("https://pictures.example/a.jpg?w=1&amp;h=2")).toBe(
    "https://pictures.example/a.jpg?w=1&amp;h=2",
  );
  expect(src("//pictures.example/a.jpg")).toBe("https://pictures.example/a.jpg");
  expect(src("https://pictures.example/&lt;b&gt;.jpg")).toBe(
    "https://pictures.example/%3Cb%3E.jpg",
  );
  expect(src("javascript:alert(1)")).toBe("data:image/gif;base64,AA");
});

test("a frame's link opens beside the page like any other", () => {
  const clean = article('<iframe src="https://video.example/embed/1"></iframe>');
  expect(clean).toMatch(/<a [^>]*target="_blank"/);
  expect(clean).toMatch(/rel="noopener noreferrer"/);
});
