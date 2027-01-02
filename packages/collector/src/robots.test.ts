import { describe, expect, test } from "bun:test";

import { parseRobots, productToken } from "./robots.ts";

const allows = (text: string, path: string) => parseRobots(text, "tsuzuri").allows(path);

describe("productToken", () => {
  test("is the name in the user agent", () => {
    expect(productToken("tsuzuri/0.1 (+https://example.com)")).toBe("tsuzuri");
    expect(productToken("My-Reader")).toBe("my-reader");
    expect(productToken("Reader2/1.0")).toBe("reader2");
    expect(productToken("  ")).toBe("tsuzuri");
  });
});

describe("parseRobots", () => {
  test("nothing said is everything allowed", () => {
    for (const text of ["", "<html>not robots</html>", "User-agent: *\nDisallow:"]) {
      expect(allows(text, "/a")).toBe(true);
    }
  });

  test("the group that names us counts, and the one for everybody else does not", () => {
    const text = "User-agent: *\nDisallow: /\n\nUser-agent: Tsuzuri/2\nDisallow: /private";
    expect(allows(text, "/a")).toBe(true);
    expect(allows(text, "/private/a")).toBe(false);
    expect(parseRobots(text, "another").allows("/a")).toBe(false);
  });

  test("a group for somebody else, or for nobody, is not ours", () => {
    for (const agent of ["360Spider", "", "2"]) {
      expect(allows(`User-agent: ${agent}\nDisallow: /`, "/a")).toBe(true);
    }
  });

  test("groups for one name are read together, and one group can have several names", () => {
    const text = [
      "user-agent: other",
      "user-agent: tsuzuri # us too",
      "disallow: /a",
      "sitemap: https://example.com/map.xml",
      "crawl-delay: 2",
      "user-agent: tsuzuri",
      "disallow: /b",
      "crawl-delay: 5",
    ].join("\r\n");
    expect([allows(text, "/a"), allows(text, "/b"), allows(text, "/c")]).toEqual([
      false,
      false,
      true,
    ]);
    expect(parseRobots(text, "tsuzuri").crawlDelay).toBe(5);
  });

  test("the longest matching rule decides, and allowing wins a tie", () => {
    const text = "User-agent: *\nDisallow: /news\nAllow: /news/public\nDisallow: /x\nAllow: /x";
    expect(allows(text, "/news/1")).toBe(false);
    expect(allows(text, "/news/public/1")).toBe(true);
    expect(allows(text, "/x")).toBe(true);
  });

  test.each([
    ["/*.php$", "/a/b.php", false],
    ["/*.php$", "/a/b.php?x=1", true],
    ["/*.php", "/a/b.php?x=1", false],
    ["/a*b*c", "/a-b-c-d", false],
    ["/a*b*c", "/a-c-b", true],
    ["/a$", "/a", false],
    ["/a$", "/ab", true],
    ["/a*a$", "/a", true],
    ["/*?q=", "/search?q=1", false],
    ["/日本", "/%E6%97%A5%E6%9C%AC/1", false],
  ])("Disallow: %s and %s", (pattern, path, allowed) => {
    expect(allows(`User-agent: *\nDisallow: ${pattern}`, path)).toBe(allowed);
  });

  test("an escape is the same in any case, and not the same as what it stands for", () => {
    const text = "User-agent: *\nDisallow: /a%2fb\nDisallow: /%7euser\nDisallow: /日本";
    for (const path of ["/a%2Fb", "/~user", "/%e6%97%a5%e6%9c%ac"]) {
      expect(allows(text, path)).toBe(false);
    }
    for (const path of ["/a/b", "/a%252Fb"]) expect(allows(text, path)).toBe(true);
  });

  test("a pattern made to be slow is not", () => {
    const text = `User-agent: *\nDisallow: /${"*a".repeat(5000)}$`;
    const startedAt = performance.now();
    expect(allows(text, `/${"a".repeat(4000)}b`)).toBe(true);
    expect(performance.now() - startedAt).toBeLessThan(200);
  });
});
