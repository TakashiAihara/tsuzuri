import { describe, expect, test } from "bun:test";

import { isInSight, layOut, shiftBetween, type WallEntry, type WallSizes } from "./wall.ts";

const picture = (shape: number): WallEntry => ({ shape, startsSection: false, isText: false });
const SIZES: WallSizes = { width: 320, gap: 10, column: 100, caption: 20, heading: 40 };

describe("a wall of pictures", () => {
  test("each goes to the shortest column, in its own shape and with its title", () => {
    const { boxes, height } = layOut([1, 2, 0.5, 1, 1].map(picture), SIZES);
    expect(boxes).toEqual([
      { left: 0, top: 0, width: 100, height: 120 },
      { left: 110, top: 0, width: 100, height: 220 },
      { left: 220, top: 0, width: 100, height: 70 },
      { left: 220, top: 80, width: 100, height: 120 },
      { left: 0, top: 130, width: 100, height: 120 },
    ]);
    expect(height).toBe(250);
  });

  test("more at the end moves nothing that is there", () => {
    const shapes = Array.from({ length: 60 }, (_, n) => picture(0.4 + ((n * 7) % 11) / 5));
    const all = layOut(shapes, SIZES).boxes;
    for (const count of [1, 2, 17, 59]) {
      expect(layOut(shapes.slice(0, count), SIZES).boxes).toEqual(all.slice(0, count));
    }
  });

  test("two columns on a screen that has room for one and a half", () => {
    const { boxes } = layOut([1, 1, 1].map(picture), { ...SIZES, width: 170 });
    expect(boxes.map((box) => [box.left, box.width])).toEqual([
      [0, 80],
      [90, 80],
      [0, 80],
    ]);
  });

  test("a heading starts below everything before it, and the pictures below the heading", () => {
    const { boxes, headings } = layOut(
      [{ ...picture(1), startsSection: true }, picture(2), { ...picture(1), startsSection: true }],
      SIZES,
    );
    expect([...headings]).toEqual([
      [0, 0],
      [2, 270],
    ]);
    expect(boxes.map((box) => box.top)).toEqual([40, 40, 310]);
  });

  test("words alone have no title under them", () => {
    const { boxes } = layOut([{ ...picture(1), isText: true }], SIZES);
    expect(boxes[0]?.height).toBe(100);
  });

  test("nothing has no height", () => {
    expect(layOut([], SIZES)).toMatchObject({ boxes: [], height: 0 });
  });

  test("in other columns the reader stays at the picture at the top of the screen", () => {
    const shapes = Array.from({ length: 40 }, () => picture(1));
    const wide = layOut(shapes, SIZES);
    const narrow = layOut(shapes, { ...SIZES, width: 210 });
    // The fourth row begins with the tenth picture, which in two columns is in the fifth.
    const above = 3 * 130 + 5;
    expect(wide.boxes[9]?.top).toBe(390);
    expect(shiftBetween(wide, narrow, above)).toBe((narrow.boxes[9]?.top ?? 0) - 390);
    expect(shiftBetween(wide, narrow, 0)).toBe(0);
    expect(shiftBetween(layOut([], SIZES), narrow, above)).toBe(0);
  });
});

describe("whether a picture was seen", () => {
  const entry = (intersectionRatio: number, height: number, isIntersecting = true) => ({
    isIntersecting,
    intersectionRatio,
    intersectionRect: { height },
    rootBounds: { height: 800 },
  });
  test("half of it is enough, and less is not", () => {
    expect(isInSight(entry(0.5, 100))).toBe(true);
    expect(isInSight(entry(0.49, 98))).toBe(false);
    expect(isInSight(entry(0, 0, false))).toBe(false);
  });
  test("of one that is taller than two screens, half a screen", () => {
    expect(isInSight(entry(0.2, 400))).toBe(true);
    expect(isInSight(entry(0.19, 380))).toBe(false);
  });
});
