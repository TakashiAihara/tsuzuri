import type { Shape } from "../reading/wall.ts";
import { createStore } from "./store.ts";

/**
 * The shapes of pictures, by address. No feed says them, so a picture is
 * fetched before there is a place for it; the browser shows the one it has
 * fetched already.
 *
 * Null is one that cannot be shown.
 */
export const shapes = createStore<ReadonlyMap<string, Shape | null>>(new Map());

/** For one that lets everything behind it wait: as most photographs are. */
const GUESS: Shape = 3 / 4;
const guessed = new Set<string>();
export const isGuess = (url: string): boolean => guessed.has(url);

/** Smaller than this is a spacer or a counter, and nothing to look at. */
const LEAST = 32;
const LOOK_MS = 50;

/** How long a picture may hold up the ones behind it. */
const PATIENCE_MS = 3_000;

const fetching = new Map<string, { image: HTMLImageElement; hasFailed: boolean; since: number }>();
/** When the last one got its shape. */
let arrivedAt = 0;
let looking: ReturnType<typeof setInterval> | undefined;

export function measure(urls: Iterable<string>): void {
  for (const url of urls) {
    if (shapes.get().has(url) || fetching.has(url)) continue;
    const one = { image: new Image(), hasFailed: false, since: Date.now() };
    one.image.onerror = () => {
      one.hasFailed = true;
    };
    one.image.src = url;
    fetching.set(url, one);
  }
  // A picture has its size long before all of it is there, and no event says so.
  if (fetching.size > 0) looking ??= setInterval(look, LOOK_MS);
}

/**
 * How much longer to wait for this one. While others arrive its turn may still
 * come. When none does, those that were asked for together are given up
 * together, and not one after the other.
 */
export function patienceFor(url: string): number {
  const since = Math.max(fetching.get(url)?.since ?? 0, arrivedAt);
  return Math.max(0, since + PATIENCE_MS - Date.now());
}

/** Do not wait for this one any longer. */
export function giveUp(url: string): void {
  if (shapes.get().has(url)) return;
  guessed.add(url);
  shapes.set((current) => new Map(current).set(url, GUESS));
}

function look(): void {
  const found: [string, Shape | null][] = [];
  for (const [url, { image, hasFailed }] of fetching) {
    const { naturalWidth: width, naturalHeight: height } = image;
    const hasSize = width > 0 && height > 0;
    if (!hasFailed && !hasSize && !image.complete) continue;
    // Kept until all of it is there, or the browser might stop fetching it.
    if (hasFailed || image.complete) fetching.delete(url);
    // Once it has a place, that stays.
    if (shapes.get().has(url)) continue;
    if (hasFailed) found.push([url, null]);
    // A drawing without a size of its own fills what it is given.
    else if (!hasSize) found.push([url, 1]);
    else found.push([url, Math.min(width, height) < LEAST ? null : height / width]);
  }
  if (found.length > 0) {
    arrivedAt = Date.now();
    shapes.set((current) => new Map([...current, ...found]));
  }
  if (fetching.size === 0) {
    clearInterval(looking);
    looking = undefined;
  }
}
