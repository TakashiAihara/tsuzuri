import { describe, expect, test } from "bun:test";

import { leadImage } from "./lead-image.ts";

describe("leadImage", () => {
  test("takes the first picture and decodes its address", () => {
    expect(
      leadImage(['<img alt="a" src="https://cdn.example/a.jpg?w=1&amp;h=2">', '<img src="b.jpg">']),
    ).toBe("https://cdn.example/a.jpg?w=1&h=2");
  });

  test("passes over a counting pixel, which is often the first image", () => {
    expect(
      leadImage([
        "<img src='https://stats.example/p.gif' width='1' height='1'>",
        "<img src='https://cdn.example/photo.jpg' width='800'>",
      ]),
    ).toBe("https://cdn.example/photo.jpg");
  });

  test("does not offer an address a page could not load from another site", () => {
    expect(leadImage(['<img src="data:image/gif;base64,R0lGOD">'])).toBeNull();
    expect(leadImage(['<img src="/relative.png">'])).toBeNull();
    expect(leadImage(["<img alt='no address'>"])).toBeNull();
  });

  test("does not mistake data-src for src", () => {
    expect(leadImage(['<img data-src="https://cdn.example/lazy.jpg">'])).toBeNull();
  });
});
