import type { Source } from "@tsuzuri/api";
import { Undo2 } from "lucide-react";
import {
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { cn } from "../cn.ts";
import { countGlances, glance, keepGlances, marks, takeBackGlances } from "../data/marks.ts";
import type { ReaderItem } from "../data/queries.ts";
import { giveUp, isGuess, measure, patienceFor, shapes } from "../data/shapes.ts";
import { useStore } from "../data/store.ts";
import { standBy } from "../data/undo.ts";
import { locale, t } from "../i18n.ts";
import { dayHeading, dayOf } from "../reading/dates.ts";
import type { Titles } from "../reading/view.ts";
import { isInSight, layOut, shiftBetween, type Wall, type WallEntry } from "../reading/wall.ts";
import { Button } from "../ui/button.tsx";
import { Clickable, Excerpt, PickBox, Title, Tools } from "./rows.tsx";

/**
 * Pictures to look through, each in its own shape and packed into columns.
 *
 * Seeing one is what reading is here, so an article is read once its picture
 * has been on the screen. And what is looked at must not move: a picture gets
 * its place when its shape is known, in the order of the list, and keeps it.
 */
export function PictureWall(props: {
  items: readonly ReaderItem[];
  feeds: ReadonlyMap<string, Source>;
  headings: boolean;
  titles: Titles;
  /** Where the keys are. */
  currentId: string | null;
  isPicking: boolean;
  isPicked: (id: string) => boolean;
  /** An article lies over the wall, so nothing on it is being seen. */
  isCovered: boolean;
  onOpen: (item: ReaderItem) => void;
  onPick: (id: string, isRange: boolean) => void;
  /** How many of the items have a place by now. */
  onPlaced: (count: number) => void;
}) {
  const { items, titles, currentId, onPlaced } = props;
  const known = useStore(shapes);
  const ref = useRef<HTMLUListElement>(null);
  const width = useWidth(ref);

  // Those that were measured before have their places at once, and Back finds
  // the page as long as it was.
  const [asked, setAsked] = useState(() => Math.max(AHEAD, known.size && shapedOf(items, known)));
  const wanted = Math.max(asked, items.findIndex((item) => item.id === currentId) + AHEAD);
  const placed = width === 0 ? 0 : Math.min(shapedOf(items, known), wanted);
  useEffect(() => measure(items.slice(0, wanted).flatMap(pictureOf)), [items, wanted]);

  const holdUp = placed < wanted ? items[placed]?.imageUrl : null;
  useEffect(() => {
    if (!holdUp) return;
    const timer = setTimeout(() => giveUp(holdUp), patienceFor(holdUp));
    return () => clearTimeout(timer);
  }, [holdUp]);

  const wall = useMemo(() => {
    const entries = items.slice(0, placed).map((item, index): WallEntry => {
      const shape = item.imageUrl ? known.get(item.imageUrl) : null;
      const before = items[index - 1];
      return {
        shape: shape ?? TEXT_SHAPE,
        isText: shape == null,
        startsSection:
          props.headings && (!before || dayOf(before.publishedAt) !== dayOf(item.publishedAt)),
      };
    });
    const rem = remInPixels();
    return layOut(entries, {
      width,
      gap: width < 640 ? 8 : 14,
      column: 13 * rem,
      caption: titles === "shown" ? CAPTION_REM * rem : 0,
      heading: HEADING_REM * rem,
    });
  }, [items, placed, known, width, titles, props.headings]);
  useSamePlace(ref, wall, `${width} ${titles} ${props.headings}`);
  useLayoutEffect(() => onPlaced(placed), [placed, onPlaced]);

  // More of them before the reader comes to the end of these.
  const end = useRef<HTMLDivElement>(null);
  const isWaiting = placed < Math.min(wanted, items.length);
  const hasMore = wanted < items.length;
  useEffect(() => {
    if (isWaiting || !hasMore || !end.current) return;
    const observer = new IntersectionObserver(
      (entries) => entries.some((entry) => entry.isIntersecting) && setAsked(wanted + AHEAD),
      { rootMargin: "1500px" },
    );
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [isWaiting, hasMore, wanted]);

  const onSeen = (ids: string[]) => glance(items.filter((item) => ids.includes(item.id)));
  const onShown = useSightings(onSeen, props.isCovered);
  useStore(marks);
  const toTakeBack = countGlances();
  const canTakeBack = toTakeBack > 0;
  useEffect(() => (canTakeBack ? standBy(takeBackGlances) : undefined), [canTakeBack]);
  useEffect(() => {
    keepGlances();
    return keepGlances;
  }, []);

  return (
    // Always longer than the screen: with a scrollbar that comes and goes the
    // columns would be of one width and then of another.
    <div className="min-h-dvh p-2 md:p-4" inert={props.isCovered}>
      <ul ref={ref} className="relative [overflow-anchor:none]" style={{ height: wall.height }}>
        {items.slice(0, placed).flatMap((item, index) => {
          const box = wall.boxes[index];
          if (!box) return [];
          const heading = wall.headings.get(index);
          const tile = (
            <Tile
              key={item.id}
              item={item}
              feeds={props.feeds}
              {...box}
              hasPicture={Boolean(item.imageUrl && known.get(item.imageUrl))}
              hasTitle={titles === "shown"}
              isCurrent={item.id === currentId}
              isPicking={props.isPicking}
              isPicked={props.isPicked(item.id)}
              onOpen={props.onOpen}
              onPick={props.onPick}
              onShown={onShown}
            />
          );
          if (heading === undefined) return [tile];
          return [
            <li
              key={`day ${item.id}`}
              className="absolute inset-x-0 flex items-end pb-2 font-medium text-muted-foreground text-xs"
              style={{ top: heading, height: `${HEADING_REM}rem` }}
            >
              <h2>{dayHeading(item.publishedAt, locale)}</h2>
            </li>,
            tile,
          ];
        })}
      </ul>
      <div ref={end} />
      {canTakeBack && !props.isCovered && (
        <Button
          variant="outline"
          title={`${t.glancesBackHint} (Z)`}
          className="fixed right-3 bottom-3 z-[5] rounded-full bg-background/90 shadow md:right-5 md:bottom-5"
          onClick={takeBackGlances}
        >
          <Undo2 />
          {t.glancesBack(toTakeBack)}
        </Button>
      )}
    </div>
  );
}

/** How many more are fetched at a time. */
const AHEAD = 30;
/** For an article that has only words. */
const TEXT_SHAPE = 0.8;
const CAPTION_REM = 1.75;
const HEADING_REM = 2.75;

const pictureOf = (item: ReaderItem): string[] => (item.imageUrl ? [item.imageUrl] : []);

/** How many items from the start on can be placed: their shapes are known. */
function shapedOf(items: readonly ReaderItem[], known: ReadonlyMap<string, unknown>): number {
  const index = items.findIndex((item) => item.imageUrl && !known.has(item.imageUrl));
  return index < 0 ? items.length : index;
}

const Tile = memo(function Tile(props: {
  item: ReaderItem;
  feeds: ReadonlyMap<string, Source>;
  left: number;
  top: number;
  width: number;
  height: number;
  hasPicture: boolean;
  hasTitle: boolean;
  isCurrent: boolean;
  isPicking: boolean;
  isPicked: boolean;
  onOpen: (item: ReaderItem) => void;
  onPick: (id: string, isRange: boolean) => void;
  onShown: (element: Element, id: string) => void;
}) {
  const { item, left, top, width, height, isCurrent, isPicking, isPicked } = props;
  const [hasFailed, setFailed] = useState(false);
  // A picture does not fade while it is being looked at, only when it was read
  // before it came here.
  const [wasRead] = useState(item.readAt !== null);
  const picture = props.hasPicture && !hasFailed ? item.imageUrl : null;
  const row = {
    item,
    feeds: props.feeds,
    isPicking,
    isPicked,
    onOpen: () => props.onOpen(item),
    onPick: (isRange: boolean) => props.onPick(item.id, isRange),
  };
  return (
    <li
      data-item={item.id}
      aria-current={isCurrent ? "true" : undefined}
      className="absolute scroll-mt-2 scroll-mb-4"
      style={{ left, top, width, height }}
    >
      <Clickable {...row} className="relative flex h-full flex-col rounded-lg hover:bg-transparent">
        <div
          className={cn(
            "relative min-h-0 grow overflow-hidden rounded-lg bg-muted",
            wasRead && item.readAt && "opacity-60",
            isCurrent && "ring-2 ring-primary ring-offset-2 ring-offset-background",
            isPicked && "ring-4 ring-primary",
          )}
        >
          {picture ? (
            <img
              src={picture}
              alt=""
              decoding="async"
              onLoad={(event) => props.onShown(event.currentTarget, item.id)}
              onError={() => setFailed(true)}
              className={cn("size-full", isGuess(picture) ? "object-contain" : "object-cover")}
            />
          ) : (
            <div className="p-3">
              <Title {...row} className={cn(NAME, "line-clamp-4 font-semibold text-sm")} />
              <Excerpt item={item} className="line-clamp-4 text-xs" />
            </div>
          )}
          {picture && !props.hasTitle && (
            <p className="absolute inset-x-0 bottom-0 bg-background/85 px-2 py-1 opacity-0 focus-within:opacity-100 group-hover/row:opacity-100">
              <Title {...row} className={cn(NAME, "block truncate text-xs")} />
            </p>
          )}
        </div>
        {picture && props.hasTitle && (
          <p className="shrink-0 px-0.5 pt-1" style={{ height: `${CAPTION_REM}rem` }}>
            <Title {...row} className={cn(NAME, "block truncate text-xs leading-5")} />
          </p>
        )}
        {!item.readAt && <span className="sr-only">{t.show.unread}</span>}
        <PickBox
          item={item}
          isPicked={isPicked}
          onPick={row.onPick}
          className={cn(
            "absolute top-2.5 left-2.5",
            !isPicking &&
              "opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:hidden",
          )}
        />
        <Tools
          item={item}
          className="absolute top-1.5 right-1.5 gap-1 [&>span]:rounded-lg [&>span]:bg-background/85"
        />
      </Clickable>
    </li>
  );
});

/** Not in bold for what is unread: by the time it is looked at it is read. */
const NAME = "font-normal text-foreground";

const remInPixels = (): number =>
  Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    // A page without a layout still has an order.
    const look = () => setWidth(element.clientWidth || 1000);
    look();
    const observer = new ResizeObserver(look);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/**
 * When everything was laid out again, scroll to where the reader was. That is
 * noted as the page scrolls: by the time the new wall is there, a shorter one
 * has already moved it.
 */
function useSamePlace(ref: RefObject<HTMLElement | null>, wall: Wall, how: string): void {
  const last = useRef({ wall, how });
  /** How much of the wall is above what can be seen of it. */
  const above = useRef(0);
  const measureAbove = useCallback(() => {
    const bar = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
    return ref.current ? bar - ref.current.getBoundingClientRect().top : 0;
  }, [ref]);
  useEffect(() => {
    const note = () => {
      above.current = measureAbove();
    };
    note();
    window.addEventListener("scroll", note, { passive: true });
    return () => window.removeEventListener("scroll", note);
  }, [measureAbove]);
  useLayoutEffect(() => {
    const before = last.current;
    last.current = { wall, how };
    if (before.how === how || above.current <= 0) return;
    const wanted = above.current + shiftBetween(before.wall, wall, above.current);
    window.scrollBy({ top: wanted - measureAbove() });
  }, [wall, how, measureAbove]);
}

/**
 * Tells once of each picture that it has been on the screen. Returns what to
 * call when one has loaded: before that there was nothing to see.
 */
function useSightings(onSeen: (ids: string[]) => void, isPaused: boolean) {
  const waiting = useRef(new Map<Element, string>());
  const observer = useRef<IntersectionObserver>(null);
  const latest = useRef(onSeen);
  useLayoutEffect(() => {
    latest.current = onSeen;
  });
  useEffect(() => {
    if (isPaused) return;
    const bar = getComputedStyle(document.documentElement).getPropertyValue("--bar");
    const covered = Number.parseFloat(bar) * remInPixels() || 0;
    const current = new IntersectionObserver(
      (entries) => {
        const ids = entries.filter(isInSight).flatMap(({ target }) => {
          current.unobserve(target);
          const id = waiting.current.get(target);
          waiting.current.delete(target);
          return id ?? [];
        });
        if (ids.length > 0) latest.current(ids);
      },
      { rootMargin: `-${covered}px 0px 0px 0px`, threshold: STEPS },
    );
    for (const element of waiting.current.keys()) current.observe(element);
    observer.current = current;
    return () => {
      current.disconnect();
      // One that is told to watch again after this would do so.
      observer.current = null;
    };
  }, [isPaused]);
  return useCallback((element: Element, id: string) => {
    waiting.current.set(element, id);
    observer.current?.observe(element);
  }, []);
}

/**
 * How much of a picture shows, each time it passes one of these. The small ones
 * are for pictures of which a whole screen is only a small part.
 */
const STEPS = [0.01, 0.02, 0.03, 0.04, ...Array.from({ length: 21 }, (_, n) => n / 20)];
