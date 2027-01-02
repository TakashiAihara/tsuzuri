/**
 * Where the pictures of a wall go: columns of one width, each picture in its
 * own shape, always at the end of the shortest column.
 *
 * What is placed depends only on what comes before it, so adding to the end
 * moves nothing. That is why a picture has to have a shape before it is placed,
 * and why this is arithmetic and not the browser's layout.
 */

/** Height divided by width. */
export type Shape = number;

export type WallEntry = {
  shape: Shape;
  /** Starts a new section, with room for a heading above it. */
  startsSection: boolean;
  /** Has its words in the picture's place, and so none under it. */
  isText: boolean;
};

export type WallSizes = {
  width: number;
  gap: number;
  /** The least a column is wide, unless there would be only one. */
  column: number;
  /** Under each picture. */
  caption: number;
  heading: number;
};

export type Box = { left: number; top: number; width: number; height: number };
export type Wall = {
  /** One per entry, with the caption in its height. */
  boxes: Box[];
  /** Where the heading of the section is that the entry with this index starts. */
  headings: ReadonlyMap<number, number>;
  height: number;
};

export function layOut(entries: readonly WallEntry[], sizes: WallSizes): Wall {
  const { gap } = sizes;
  const count = Math.max(2, Math.floor((sizes.width + gap) / (sizes.column + gap)));
  const width = Math.max(1, Math.floor((sizes.width - gap * (count - 1)) / count));
  const ends = new Array<number>(count).fill(0);
  const headings = new Map<number, number>();
  const boxes = entries.map((entry, index): Box => {
    if (entry.startsSection) {
      const top = Math.max(...ends);
      headings.set(index, top);
      ends.fill(top + sizes.heading);
    }
    const column = ends.indexOf(Math.min(...ends));
    const top = ends[column] as number;
    const height = Math.round(width * entry.shape) + (entry.isText ? 0 : sizes.caption);
    ends[column] = top + height + gap;
    return { left: column * (width + gap), top, width, height };
  });
  return { boxes, headings, height: Math.max(0, Math.max(...ends) - gap) };
}

/**
 * How far to scroll so that the reader still sees the same after the wall was
 * laid out again, in columns of another width. `above` is how much of it is
 * over the top of the screen.
 */
export function shiftBetween(before: Wall, after: Wall, above: number): number {
  if (above <= 0) return 0;
  let first = -1;
  for (const [index, box] of before.boxes.entries()) {
    if (box.top + box.height <= above) continue;
    if (first < 0 || box.top < (before.boxes[first] as Box).top) first = index;
  }
  const from = before.boxes[first];
  const to = after.boxes[first];
  return from && to ? to.top - from.top : 0;
}

/**
 * Whether as much of a picture is on the screen as it takes to have seen it:
 * half of it or, when it is taller than that leaves room for, half a screen.
 */
export function isInSight(
  entry: Pick<IntersectionObserverEntry, "isIntersecting" | "intersectionRatio"> & {
    intersectionRect: { height: number };
    rootBounds: { height: number } | null;
  },
): boolean {
  if (!entry.isIntersecting) return false;
  const screen = entry.rootBounds?.height ?? Number.POSITIVE_INFINITY;
  return entry.intersectionRatio >= 0.5 || entry.intersectionRect.height >= screen / 2;
}
