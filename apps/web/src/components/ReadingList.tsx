import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import type { ItemsTarget, Source } from "@tsuzuri/api";
import { ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { useChangeSearch, useReaderSearch } from "../address.ts";
import { cn } from "../cn.ts";
import { isHeld, run, useCommands } from "../commands.ts";
import { mark, toggleRead, toggleStar } from "../data/marks.ts";
import { overlay } from "../data/overlay.ts";
import { itemQuery, type ReaderItem } from "../data/queries.ts";
import {
  clearSelection,
  selectAll,
  selection,
  selectRange,
  toggleSelected,
} from "../data/selection.ts";
import { useStore } from "../data/store.ts";
import { say } from "../data/toast.ts";
import { locale, t } from "../i18n.ts";
import { dayHeading, dayOf } from "../reading/dates.ts";
import type { Mode, Titles } from "../reading/view.ts";
import { Button, buttonStyle } from "../ui/button.tsx";
import { useMediaQuery } from "../useMediaQuery.ts";
import { Article, ReadButton, StarButton } from "./Article.tsx";
import { PictureWall } from "./PictureWall.tsx";
import { PickBox, Row } from "./rows.tsx";
import { SelectionBar } from "./SelectionBar.tsx";
import { LoadError } from "./states.tsx";

/**
 * A list to read through: the rows, the open article among them or beside
 * them, and the keys that go from one to the next.
 *
 * Knows nothing about where the items come from, so that a label and a search
 * are read the same way.
 */
export function ReadingList(props: {
  items: readonly ReaderItem[];
  /**
   * The open article when it is not among the items. One that was open when the
   * page was loaded again is read by now, and in no list of what is unread.
   */
  elsewhere?: ReaderItem | undefined;
  feeds: ReadonlyMap<string, Source>;
  mode: Mode;
  headings: boolean;
  titles: Titles;
  hasMore: boolean;
  /** Resolves to all items, the new ones included, or to null when it failed. */
  loadMore: () => Promise<readonly ReaderItem[] | null>;
  loadError?: Error | null;
  /** Mark what is above or below an item read, items that are not loaded included. */
  markBeyond: (item: ReaderItem, side: "above" | "below") => void;
  /** All that the list is of, loaded or not, for the daemon to find. */
  everything: ItemsTarget | null;
  /** Instead of the rows when there are none. */
  empty: ReactNode;
  /** Where the next article is when this list has no more. */
  goOn?: { name: string; go: () => void } | undefined;
}) {
  const { items, elsewhere, feeds, hasMore, loadMore } = props;
  const { item: openId } = useReaderSearch();
  const changeSearch = useChangeSearch();
  const client = useQueryClient();
  /** Where the keys are. Follows the open article, and stays when it closes. */
  const [focusId, setFocusId] = useState<string | null>(openId ?? null);
  const isWide = useMediaQuery("(min-width: 1024px)");
  // Beside a list there has to be room for an article.
  const mode = props.mode === "column" && !isWide ? "magazine" : props.mode;

  /** In the other modes an article opens among the rows. */
  const isApart = mode === "column" || mode === "pictures";
  /** How much of the list is on the wall: see PictureWall. */
  const [placed, setPlaced] = useState(0);

  const currentId = openId ?? focusId;
  const index = items.findIndex((item) => item.id === currentId);
  const openItem = openId ? (items.find((item) => item.id === openId) ?? elsewhere) : undefined;

  const { history } = useRouter();
  /** The same as focusId, for a key that comes before the next render. */
  const focused = useRef(focusId);
  /** On the way out of an article by a step back, which takes the browser a moment. */
  const leaving = useRef(false);
  /** Opened while on the way out: its address has to wait until there. */
  const queued = useRef<string | null>(null);

  /**
   * Where the keys are by now. What is drawn follows the address a moment
   * later, and a second key pressed within that moment has to count from here.
   */
  const where = (): { id: string | null; isOpen: boolean } => {
    if (queued.current) return { id: queued.current, isOpen: true };
    const id = leaving.current ? null : new URLSearchParams(history.location.search).get("item");
    return { id: id ?? focused.current, isOpen: id !== null };
  };
  const here = (): ReaderItem | undefined => {
    const { id } = where();
    return items.find((item) => item.id === id) ?? (elsewhere?.id === id ? elsewhere : undefined);
  };
  const moveTo = (id: string | null) => {
    focused.current = id;
    setFocusId(id);
  };

  /**
   * Where to scroll once it is drawn. The row by itself does not do: until the
   * address has followed, the article that is being left is still the open one.
   */
  const goal = useRef<Goal | null>(openId ? { id: openId, isOpen: true, hadFocus: false } : null);
  /** The wall lies under the article, and is not to move for one that is in sight on it. */
  const isUnderneath = (to: Goal, row: HTMLElement) =>
    mode === "pictures" && !to.isStep && isInSight(row);
  const wasOpen = useRef(false);
  const wasAlone = useRef(false);

  /** Opening is a step of its own for Back, noted with the step: a reload keeps it. */
  const enter = (id: string) => changeSearch({ item: id }, { state: { opened: true } });

  const open = (item: ReaderItem) => {
    const { id, isOpen } = where();
    if (!isOpen || item.id !== id) {
      goal.current = { id: item.id, isOpen: true, hadFocus: isFocusWithin(id, item.id) };
      toldEnd.current = 0;
      moveTo(item.id);
      if (leaving.current) queued.current = item.id;
      else if (!isOpen) enter(item.id);
      // From one article to the next is not a step for Back: it closes the
      // article, however many were read.
      else {
        const { opened } = history.location.state;
        changeSearch({ item: item.id }, { replace: true, state: { opened: opened === true } });
      }
    }
    mark(item, { read: true });
  };

  const close = () => {
    const { id, isOpen } = where();
    if (!isOpen || !id) return;
    // One that is not in the list has no row to come back to.
    goal.current = items.some((item) => item.id === id)
      ? { id, isOpen: false, hadFocus: isFocusWithin(id) }
      : null;
    moveTo(id);
    if (queued.current) queued.current = null;
    else if (history.location.state.opened) {
      // The way Back would, or Back would have a step left that changes nothing.
      leaving.current = true;
      history.back();
    } else changeSearch({ item: undefined }, { replace: true });
  };

  useLayoutEffect(() => {
    if (openId) return;
    leaving.current = false;
    const next = queued.current;
    queued.current = null;
    if (next) enter(next);
  });

  /** When the reader was last told that this was the end, or 0. */
  const toldEnd = useRef(0);
  const atEnd = (isRepeat: boolean) => {
    const now = Date.now();
    const since = now - toldEnd.current;
    // Neither a key that is held down nor a quick row of presses runs on into
    // the next list.
    const isMeant = !isRepeat && since > QUICK_MS;
    if (props.goOn && toldEnd.current && isMeant) return props.goOn.go();
    if (isMeant || !toldEnd.current) {
      say(props.goOn ? t.endOfListOn(props.goOn.name) : t.endOfList);
    }
    toldEnd.current = now;
  };

  const isMounted = useRef(false);
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);
  const going = useRef(false);
  const step = async (by: 1 | -1, arrive: (item: ReaderItem) => void) => {
    const isRepeat = isHeld();
    let list = items;
    const { id, isOpen } = where();
    const from = list.findIndex((item) => item.id === id);
    let target = list[from < 0 ? (by === 1 ? 0 : -1) : from + by];
    // A wall is scrolled through, and the keys go on from where it is by now.
    if (mode === "pictures" && !isOpen && by === 1) {
      const shown = [...document.querySelectorAll<HTMLElement>("li[data-item]")].filter(isInSight);
      const first = list.find((item) => item.id === shown[0]?.dataset.item);
      if (first && !shown.some((row) => row.dataset.item === id)) target = first;
    }
    if (!target && by === 1 && hasMore) {
      // Keys come faster than pages.
      if (going.current) return;
      going.current = true;
      const loaded = await loadMore();
      going.current = false;
      // The end of the list says what went wrong. Whoever went elsewhere
      // meanwhile is not called back.
      if (!loaded || !isMounted.current || where().id !== id) return;
      list = loaded;
      target = list[from + 1];
    }
    if (target) arrive(target);
    else if (by === 1) atEnd(isRepeat);
  };

  const focus = (item: ReaderItem) => {
    // Beside an open article the list moves on its own; within one it cannot.
    close();
    moveTo(item.id);
    goal.current = { id: item.id, isOpen: false, isStep: true, hadFocus: false };
    toldEnd.current = 0;
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: these are what moves the page; goal says whether it was meant to
  useLayoutEffect(() => {
    const isAlone = openItem !== undefined && openItem === elsewhere;
    const to =
      goal.current ??
      // Closed by Back: the row it leaves is where the reader was.
      (wasOpen.current && !openId && focusId
        ? { id: focusId, isOpen: false, hadFocus: false }
        : // Its page of the list has come, and it takes its place there.
          wasAlone.current && !isAlone && openItem
          ? { id: openItem.id, isOpen: true, hadFocus: false }
          : null);
    wasOpen.current = openId !== undefined;
    wasAlone.current = isAlone;
    if (!to || to.id !== currentId || to.isOpen !== (openId !== undefined)) return;
    // Not the article itself, where that lies over the list.
    const row = document.querySelector<HTMLElement>(
      `${mode === "pictures" ? "li" : ""}[data-item="${to.id}"]`,
    );
    if (!row) return;
    goal.current = null;
    if (!isUnderneath(to, row)) {
      row.scrollIntoView({ block: to.isOpen && !isApart ? "start" : "nearest" });
    }
    if (to.isOpen && mode === "column") window.scrollTo({ top: 0 });
    // What had the focus is no longer there, and a screen reader would start
    // over from the top of the page.
    if (to.hadFocus) {
      const next = to.isOpen
        ? document.querySelector<HTMLElement>("[data-open] [data-article]")
        : row.querySelector<HTMLElement>("a[href]");
      next?.focus({ preventScroll: true });
    }
  }, [openId, focusId, mode, items, elsewhere, placed]);

  // The next body is there before it is asked for, and so is the next page.
  useEffect(() => {
    if (index < 0) return;
    const next = items[index + 1];
    if (openId && next) client.prefetchQuery(itemQuery(next.id));
    if (hasMore && index >= items.length - 10) loadMore();
  }, [index, openId, items, hasMore, loadMore, client]);

  const picked = useStore(selection);
  // What was picked is of this list.
  useEffect(() => clearSelection, []);

  /** Choose tags for what is picked, or for the article the keys are on. */
  const chooseTags = (what: "tag" | "untag") => {
    const picks = selection.get();
    // Not for some of them while the rest is still being looked up.
    if (picks?.isFinding) return;
    const item = here();
    const ids = picks ? [...picks.ids] : item ? [item.id] : [];
    if (ids.length === 0) return;
    const chosen = new Set(ids);
    const onPage = (elsewhere ? [elsewhere, ...items] : items).filter(({ id }) => chosen.has(id));
    const known = onPage.length === ids.length ? onPage : null;
    // Nothing to choose from, and an empty box would leave the reader to guess why.
    if (what === "untag" && known?.every((one) => one.tags.length === 0)) {
      return say(t.nothingToUntag);
    }
    overlay.set({ kind: "tag", on: { what, ids, items: known } });
  };

  /** With nothing here, the next article is in the next list. */
  const goOn = () => {
    if (!isHeld()) props.goOn?.go();
  };
  /** Do something with the article the keys are on, if there is one. */
  const withHere = (act: (item: ReaderItem) => void) => () => {
    const item = here();
    if (item) act(item);
  };
  useCommands({
    next: () => (items.length === 0 ? goOn() : void step(1, open)),
    previous: () => void step(-1, open),
    focusNext: () => void step(1, focus),
    focusPrevious: () => void step(-1, focus),
    toggleOpen: () => (where().isOpen ? close() : withHere(open)()),
    // One thing at a time: the article, and then what was picked.
    close: () => (where().isOpen ? close() : clearSelection()),
    tag: () => chooseTags("tag"),
    untag: () => chooseTags("untag"),
    select: withHere((item) => toggleSelected(item.id)),
    selectAll: () => {
      if (props.everything && items.length > 0) selectAll(props.everything);
    },
    pageDown: () => {
      const { id, isOpen } = where();
      if (!isOpen && mode === "pictures" && items.length > 0) return pageBy(1);
      if (!isOpen) {
        const start = here() ?? items[0];
        return start ? open(start) : goOn();
      }
      const article = document.querySelector("[data-open] [data-article]");
      // Not drawn yet, or short only because its text is on the way: not read
      // to its end.
      if (id !== openId || !article || article.querySelector("[data-loading]")) return;
      if (article.getBoundingClientRect().bottom > screenEnd() + 8) pageBy(1);
      else step(1, open);
    },
    pageUp: () => pageBy(-1),
    openOriginal: withHere((item) => {
      window.open(item.url, "_blank", "noopener,noreferrer");
      mark(item, { read: true });
    }),
    toggleRead: withHere(toggleRead),
    toggleStar: withHere(toggleStar),
    markBelowRead: withHere((item) => props.markBeyond(item, "below")),
    markAboveRead: withHere((item) => props.markBeyond(item, "above")),
  });

  // The same functions on every render, so that a step redraws the two rows it
  // is about and not the thousand it is not.
  const pick = (id: string, isRange: boolean) =>
    isRange
      ? selectRange(
          id,
          items.map((item) => item.id),
        )
      : toggleSelected(id);
  const latest = useRef({ open, close, pick });
  useLayoutEffect(() => {
    latest.current = { open, close, pick };
  });
  const onOpen = useCallback((item: ReaderItem) => latest.current.open(item), []);
  const onClose = useCallback(() => latest.current.close(), []);
  const onPick = useCallback(
    (id: string, isRange: boolean) => latest.current.pick(id, isRange),
    [],
  );

  const drawRow = (rowMode: RowMode) => (item: ReaderItem, position: number) => {
    const before = items[position - 1];
    const heading =
      props.headings && (!before || dayOf(before.publishedAt) !== dayOf(item.publishedAt));
    const isOpen = item.id === openId;
    return (
      <Entry
        key={item.id}
        item={item}
        feeds={feeds}
        mode={rowMode}
        isOpen={isOpen}
        isCurrent={item.id === currentId}
        heading={heading ? dayHeading(item.publishedAt, locale) : null}
        isPicking={picked !== null}
        isPicked={picked?.ids.has(item.id) ?? false}
        onOpen={onOpen}
        onClose={onClose}
        onPick={onPick}
      />
    );
  };
  const more = <LoadMore active={hasMore} loadMore={loadMore} error={props.loadError ?? null} />;
  const list = mode !== "pictures" && (
    <>
      <ul className={cn(mode === "card" ? CARDS : "divide-y divide-border")}>
        {items.map(drawRow(mode))}
      </ul>
      {more}
    </>
  );

  const alone = openItem && openItem === elsewhere && (
    <div data-open="" data-item={openItem.id} className="border-border border-b-4">
      <Article key={openItem.id} item={openItem} feeds={feeds} onClose={onClose} />
    </div>
  );

  return (
    <>
      {picked && (
        <SelectionBar
          selection={picked}
          allOf={props.everything && "search" in props.everything ? "search" : "list"}
        />
      )}
      {items.length === 0 ? (
        <>
          {alone}
          {props.empty}
        </>
      ) : mode === "column" ? (
        <div className="grid grid-cols-[minmax(18rem,24rem)_1fr]">
          <div className="sticky top-[calc(var(--bar)+var(--picking,0px))] h-[calc(100dvh-var(--bar)-var(--picking,0px))] overflow-y-auto border-border border-r">
            {list}
          </div>
          <div data-open={openItem ? "" : undefined} className="min-w-0">
            {openItem ? (
              <Article key={openItem.id} item={openItem} feeds={feeds} />
            ) : (
              <p className="p-10 text-center text-muted-foreground text-sm">
                <kbd>J</kbd> {t.commands.next}
              </p>
            )}
          </div>
        </div>
      ) : mode === "pictures" ? (
        <>
          <PictureWall
            items={items}
            feeds={feeds}
            headings={props.headings}
            titles={props.titles}
            currentId={currentId}
            isPicking={picked !== null}
            isPicked={(id) => picked?.ids.has(id) ?? false}
            isCovered={openItem !== undefined}
            onOpen={onOpen}
            onPick={onPick}
            onPlaced={setPlaced}
          />
          {placed < items.length ? (
            <p className="py-8 text-center text-muted-foreground text-sm">{t.loading}</p>
          ) : (
            more
          )}
          {openItem && <Over key={openItem.id} item={openItem} feeds={feeds} onClose={onClose} />}
        </>
      ) : (
        <>
          {alone}
          {list}
        </>
      )}
      {openItem && <TouchBar item={openItem} />}
    </>
  );
}

/**
 * What is loaded above or below an item. One that is open but not in the list
 * stands above all of it.
 */
export function beyond(
  items: readonly ReaderItem[],
  item: ReaderItem,
  side: "above" | "below",
): readonly ReaderItem[] {
  const index = items.findIndex((other) => other.id === item.id);
  return side === "above" ? items.slice(0, Math.max(0, index)) : items.slice(index + 1);
}

type Goal = {
  id: string;
  /** Open, and to be read from its top; or a row, which only has to be in sight. */
  isOpen: boolean;
  /** Stepped to without opening it, so it has to be in sight as a whole. */
  isStep?: boolean;
  /** The keyboard's focus was in what this takes the place of. */
  hadFocus: boolean;
};

/** Whether any of it is on the screen, below the bar. */
function isInSight(row: HTMLElement): boolean {
  const { top, bottom } = row.getBoundingClientRect();
  const bar = Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
  return bottom > bar && top < window.innerHeight;
}

function isFocusWithin(...ids: (string | null)[]): boolean {
  const entry = document.activeElement?.closest("[data-item]")?.getAttribute("data-item");
  return entry != null && ids.includes(entry);
}

/** Where the screen ends for reading: the bar for a thumb lies over the rest. */
function screenEnd(): number {
  const bar = document.querySelector<HTMLElement>("[data-touch-bar]");
  return window.innerHeight - (bar?.offsetHeight ?? 0);
}

/** Presses closer together than this are a run through the list, and not an answer. */
const QUICK_MS = 300;

const CARDS =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-x-4 gap-y-2 p-3 md:p-4";

function pageBy(direction: 1 | -1): void {
  const scroller = document.querySelector("[data-over]") ?? window;
  // Less than a screen, so that the last lines read are still there.
  scroller.scrollBy({ top: direction * (window.innerHeight - 96) * 0.9 });
}

/**
 * An article over the wall it was opened from, which stays as it is under it.
 * There is no place in the wall that would not push the pictures apart.
 */
function Over(props: {
  item: ReaderItem;
  feeds: ReadonlyMap<string, Source>;
  onClose: () => void;
}) {
  const { item } = props;
  const ref = useRef<HTMLDivElement>(null);
  // Or the arrow keys would scroll the page under it.
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>("[data-article]")?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={ref}
      data-over=""
      data-open=""
      data-item={item.id}
      className="fixed inset-x-0 top-[calc(var(--bar)+var(--picking,0px))] bottom-0 z-10 overflow-y-auto overscroll-contain bg-background lg:left-[17rem]"
    >
      {/* A little more than fits, or the wheel would scroll what is under it. */}
      <div className="min-h-[calc(100%+1px)] pb-16 md:pb-0">
        <Article item={item} feeds={props.feeds} onClose={props.onClose} withPicture />
      </div>
    </div>
  );
}

/** The pictures have no rows. */
type RowMode = Exclude<Mode, "pictures">;

const Entry = memo(function Entry(props: {
  item: ReaderItem;
  feeds: ReadonlyMap<string, Source>;
  mode: RowMode;
  isOpen: boolean;
  isCurrent: boolean;
  heading: string | null;
  isPicking: boolean;
  isPicked: boolean;
  onOpen: (item: ReaderItem) => void;
  onClose: () => void;
  onPick: (id: string, isRange: boolean) => void;
}) {
  const { item, feeds, mode, isOpen, isCurrent, isPicked } = props;
  const inPlace = isOpen && mode !== "column";
  return (
    <>
      {props.heading && (
        <li
          className={cn(
            "bg-background px-3 pt-5 pb-1.5 font-medium text-muted-foreground text-xs md:px-4",
            mode === "card" && "col-span-full px-0 md:px-0",
          )}
        >
          <h2>{props.heading}</h2>
        </li>
      )}
      <li
        data-item={item.id}
        data-open={inPlace ? "" : undefined}
        aria-current={isCurrent ? "true" : undefined}
        className={cn(
          "scroll-mb-4",
          // A picture would cover a mark along the edge.
          isCurrent &&
            (mode === "card" && !inPlace
              ? "rounded-lg ring-2 ring-primary ring-offset-4 ring-offset-background"
              : "shadow-[inset_3px_0_0_var(--primary)]"),
          isOpen && mode === "column" && "bg-accent",
          isPicked && "bg-primary/10",
          inPlace && mode === "card" && "col-span-full rounded-lg border border-border",
        )}
      >
        {props.isPicking && (mode === "expanded" || inPlace) && (
          // In full it has no row to hold the box.
          <p className="flex items-center gap-2 px-4 pt-4 text-muted-foreground text-sm md:px-8">
            <PickBox
              item={item}
              isPicked={isPicked}
              onPick={(isRange) => props.onPick(item.id, isRange)}
            />
            <span aria-hidden="true">{t.selectArticles}</span>
          </p>
        )}
        {mode === "expanded" ? (
          <NearScreen>
            <Article item={item} feeds={feeds} onClose={isOpen ? props.onClose : undefined} />
          </NearScreen>
        ) : inPlace ? (
          <Article item={item} feeds={feeds} onClose={props.onClose} />
        ) : (
          <Row
            mode={mode}
            item={item}
            feeds={feeds}
            isPicking={props.isPicking}
            isPicked={isPicked}
            onOpen={() => props.onOpen(item)}
            onPick={(isRange) => props.onPick(item.id, isRange)}
          />
        )}
      </li>
    </>
  );
});

/** Draws its content once it comes near the screen, and keeps it from then on. */
function NearScreen({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || !ref.current) return;
    const observer = new IntersectionObserver(
      (entries) => entries.some((entry) => entry.isIntersecting) && setNear(true),
      { rootMargin: "1000px" },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near]);
  return near ? children : <div ref={ref} className="h-96" />;
}

function LoadMore(props: {
  active: boolean;
  loadMore: () => Promise<unknown>;
  error: Error | null;
}) {
  const { loadMore, error } = props;
  const active = props.active && !error;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active || !ref.current) return;
    const observer = new IntersectionObserver(
      (entries) => entries.some((entry) => entry.isIntersecting) && loadMore(),
      { rootMargin: "800px" },
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [active, loadMore]);
  // Room below the last row, so that it can be scrolled up to the top when it opens.
  return (
    <div
      ref={ref}
      className={cn("text-center text-muted-foreground text-sm", !active && "h-[40vh]")}
    >
      {active && <p className="py-8">{t.loading}</p>}
      {error && <LoadError error={error} retry={loadMore} />}
    </div>
  );
}

/** What the keys do, for a thumb. Only while an article is open, and only on a small screen. */
function TouchBar({ item }: { item: ReaderItem }) {
  return (
    <div
      data-touch-bar
      className="fixed inset-x-0 bottom-0 z-20 flex border-border border-t bg-background pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      <Button size="touch" onClick={() => run({ do: "previous" })}>
        <ChevronUp />
        {t.previous}
      </Button>
      <ReadButton item={item} touch />
      <StarButton item={item} touch />
      <a
        href={item.url}
        target="_blank"
        rel="noopener noreferrer"
        className={buttonStyle({ size: "touch" })}
      >
        <ExternalLink />
        {t.original}
      </a>
      <Button size="touch" onClick={() => run({ do: "next" })}>
        <ChevronDown />
        {t.next}
      </Button>
    </div>
  );
}
