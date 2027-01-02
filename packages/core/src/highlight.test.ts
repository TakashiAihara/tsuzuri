import { describe, expect, test } from "bun:test";

import { searchSnippet } from "./highlight.ts";
import { snippetToText } from "./snippet.ts";

const mark = (text: string) => `<span class="keyword">${text}</span>`;

describe("searchSnippet", () => {
  test("wraps every match in the excerpt", () => {
    expect(searchSnippet("Rust 1.90 is out. Rust!", ["rust"])).toBe(
      `${mark("Rust")} 1.90 is out. ${mark("Rust")}!`,
    );
  });

  test("escapes the article's own markup", () => {
    const snippet = searchSnippet('Q&A <b> "Rust"', ["Rust"]);
    expect(snippet).toBe(`Q&amp;A &lt;b&gt; &quot;${mark("Rust")}&quot;`);
    expect(snippetToText(snippet)).toBe('Q&A <b> "Rust"');
  });

  test("a word matches whole, Japanese matches anywhere", () => {
    expect(searchSnippet("He said AI", ["ai"])).toBe(`He said ${mark("AI")}`);
    expect(searchSnippet("機械学習の論文", ["学習"])).toBe(`機械${mark("学習")}の論文`);
    expect(searchSnippet("生成AIの話", ["生成ai"])).toBe(`${mark("生成AI")}の話`);
  });

  test("shows the text as written, whatever width it was searched in", () => {
    expect(searchSnippet("新しいﾌﾞﾛｸﾞです", ["ブログ"])).toBe(`新しい${mark("ﾌﾞﾛｸﾞ")}です`);
    expect(searchSnippet("㍿と株式会社", ["株式会社"])).toBe(`${mark("㍿")}と${mark("株式会社")}`);
  });

  test("a match inside a character that stands for several marks it whole", () => {
    expect(searchSnippet("㍿", ["株式"])).toBe(mark("㍿"));
    expect(searchSnippet("㍿の株式", ["株式"])).toBe(`${mark("㍿")}の${mark("株式")}`);
    expect(searchSnippet("㍿", ["株式", "会社"])).toBe(mark("㍿"));
  });

  test("looks as far as the search does, which counts an emoji once", () => {
    const text = `${"😀".repeat(99_990)}本題`;
    expect(searchSnippet(text, ["本題"])).toContain(mark("本題"));
    expect(searchSnippet(`${"😀".repeat(99_999)}本題`, ["本題"])).toBeNull();
  });

  test("letters with any accent belong to the word, and a sign between two does not", () => {
    expect(searchSnippet("tiếng Việt", ["ti"])).toBeNull();
    expect(searchSnippet("tiếng Việt", ["việt"])).toBe(`tiếng ${mark("Việt")}`);
    expect(searchSnippet("ọ̀nà", ["ọ"])).toBeNull();
    expect(searchSnippet("a÷b", ["a"])).toBe(`${mark("a")}÷b`);
  });

  test("a space beside a word does not count, as in the search", () => {
    expect(searchSnippet("the iPhone 15 case", ["iphone15"])).toBe(`the ${mark("iPhone 15")} case`);
  });

  test("an unfinished word matches only on the second attempt", () => {
    expect(searchSnippet("Rust is out", ["rus"])).toBeNull();
    expect(searchSnippet("Rust is out", ["rus"], { unfinished: ["rus"] })).toBe(
      `${mark("Rus")}t is out`,
    );
  });

  test("terms are text, not a pattern", () => {
    expect(searchSnippet("C++ (2026)", ["c++", "(2026)", ".*"])).toBe(
      `${mark("C++")} ${mark("(2026)")}`,
    );
  });

  test("starts shortly before the first match and stays short", () => {
    const text = `${"前置き。".repeat(100)}本題${"続き。".repeat(100)}`;
    const shown = snippetToText(searchSnippet(text, ["本題"]));
    expect(shown).toContain("本題");
    expect(shown.indexOf("本題")).toBeLessThanOrEqual(30);
    expect(shown.length).toBeLessThanOrEqual(120);
  });

  test("stays short when the term is a whole page", () => {
    const page = "貼り付けた文。".repeat(5_000);
    const shown = searchSnippet(`前置き。${page}`, [page]) as string;
    expect(shown).toStartWith('前置き。<span class="keyword">貼り付けた文。');
    expect(shown).toEndWith("</span>");
    expect(shown.length).toBeLessThan(400);
    // A term that fits is shown to its end.
    const sentence = "文。".repeat(100);
    for (const terms of [[sentence], ["文。", sentence], [sentence, "文。"]]) {
      expect(searchSnippet(`前置き。${sentence}`, terms)).toBe(
        `前置き。<span class="keyword">${sentence}</span>`,
      );
    }
  });

  test("does not cut an emoji in half", () => {
    const shown = searchSnippet(`${"😀".repeat(40)}x本題${"😀".repeat(80)}`, ["本題"]);
    expect(shown?.isWellFormed()).toBe(true);
  });

  test.each([
    ["e\u0301", "an accent of its own"],
    ["👩‍💻", "an emoji of several"],
    ["ｶﾞ", "a voicing mark"],
  ])("does not cut %s, %s, in half at either end", (character) => {
    for (let n = 0; n < 8; n++) {
      const before = character.repeat(20) + "。".repeat(n);
      const after = "。".repeat(n) + character.repeat(40);
      const shown = searchSnippet(`${before}本題${after}`, ["本題"]) as string;
      const [left, right] = shown.split(mark("本題")) as [string, string];
      expect(left.replaceAll(character, "")).toBe("。".repeat(n));
      expect(right.replaceAll(character, "")).toBe("。".repeat(n));
    }
  });

  test("a dotted capital I is an i, as in the search", () => {
    expect(searchSnippet("İstanbul 1", ["istanbul"])).toBe(`${mark("İstanbul")} 1`);
  });

  test("the character the search marks words with is a space", () => {
    expect(searchSnippet("a b", ["a\x1fb"])).toBe(mark("a b"));
    expect(searchSnippet("a\x1fb", ["a b"])).toBe(mark("a\x1fb"));
  });

  test("Greek capitals and decomposed Korean", () => {
    expect(searchSnippet("ο σοφος", ["ΣΟΦΟΣ"])).toBe(`ο ${mark("σοφος")}`);
    const korean = "한국어 뉴스".normalize("NFD");
    expect(searchSnippet(korean, ["뉴스"])).toContain(mark("뉴스".normalize("NFD")));
  });

  test("marks of any script are merged as the search does", () => {
    // آ and ऩ, each written as a letter and a mark.
    for (const written of ["\u0627\u0653", "\u0928\u093c"]) {
      const merged = written.normalize("NFC");
      expect(merged).toHaveLength(1);
      expect(searchSnippet(`${written} 1`, [merged])).toBe(`${mark(written)} 1`);
    }
  });

  test("every character that may be merged into the one before stays with it", () => {
    const merges = /^[\p{M}\u1160-\u11ff\ud7b0-\ud7ff]/u;
    for (let code = 0x21; code < 0x110000; code++) {
      if (code >= 0xd800 && code < 0xe000) continue;
      const character = String.fromCodePoint(code);
      if (!merges.test(character.normalize("NFKC"))) continue;
      // Marked whole, so the two were taken together.
      const snippet = searchSnippet(`中${character}`, ["中"]);
      if (snippet !== mark(`中${character}`)) throw new Error(`U+${code.toString(16)}: ${snippet}`);
    }
    expect(searchSnippet("ㄱㅏ", ["가"])).toBe(mark("ㄱㅏ"));
    expect(searchSnippet("ﾡￂ", ["가"])).toBe(mark("ﾡￂ"));
  });

  test("terms that overlap are marked as one", () => {
    expect(searchSnippet("㍿の話", ["株式", "会社の話"])).toBe(mark("㍿の話"));
    expect(searchSnippet("機械学習の話", ["機械学", "学習"])).toBe(`${mark("機械学習")}の話`);
  });

  test("a space that is not beside a word counts", () => {
    expect(searchSnippet("صلىاللهعليهوسلم", ["ﷺ"])).toBeNull();
    expect(searchSnippet("صلى الله عليه وسلم", ["ﷺ"])).toBe(mark("صلى الله عليه وسلم"));
  });

  test("letters and digits in turn take no longer than others", () => {
    const term = `${"a1".repeat(5_000)}a2`;
    const text = `${"a 1 ".repeat(5_000)}a 3 ${term}`;
    const started = performance.now();
    expect(searchSnippet(text, [term])).toContain(mark(term.slice(0, 300)));
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("no match, no snippet", () => {
    expect(searchSnippet("Rust", ["Go"])).toBeNull();
    expect(searchSnippet("Rust", [])).toBeNull();
  });
});
