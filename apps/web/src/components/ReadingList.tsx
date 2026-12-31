import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import type { Source } from "@tsuzuri/api";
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
import { run, useCommands } from "../commands.ts";
import { mark } from "../data/marks.ts";
import { itemQuery, type ReaderItem } from "../data/queries.ts";
import { say } from "../data/toast.ts";
import { locale, t } from "../i18n.ts";
import { dayHeading, dayOf } from "../reading/dates.ts";
import type { Mode } from "../reading/view.ts";
import { Button, buttonStyle } from "../ui/button.tsx";
import { useMediaQuery } from "../useMediaQuery.ts";
import { Article, ReadButton, StarButton } from "./Article.tsx";
import { Row } from "./rows.tsx";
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
  hasMore: boolean;
  /** Resolves to all items, the new ones included, or to null when it failed. */
  loadMore: () => Promise<readonly ReaderItem[] | null>;
  loadError?: Error | null;
  /** Mark what is above or below an item read, items that are not loaded included. */
  markBeyond: (item: ReaderItem, side: "above" | "below") => void;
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

  const currentId = openId ?? focusId;
  const index = items.findIndex((item) => item.id === currentId);
  const openItem = openId ? (items.find((item) => item.id === openId) ?? elsewhere) : undefined;
  const current = items[index] ?? openItem;

  /**
   * Where the keys are by now. The address follows a moment later, and a second
   * key pressed within that moment has to count from here.
   */
  const at = useRef({ id: currentId, isOpen: openId !== undefined });
  useLayoutEffect(() => {
    at.current = { id: currentId, isOpen: openId !== undefined };
  }, [currentId, openId]);
  const router = useRouter();
  /** Whether the open article is a step of its own in the browser's history. */
  const steppedIn = useRef(router.state.location.state.opened === true);
  /**
   * Where to scroll once it is drawn. The row by itself does not do: the
   * address follows a moment after the rest, and until then the article that is
   * being left is still the open one.
   */
  const goal = useRef<Goal | null>(openId ? { id: openId, isOpen: true, hadFocus: false } : null);
  const wasOpen = useRef(false);

  const open = (item: ReaderItem) => {
    const { id, isOpen } = at.current;
    at.current = { id: item.id, isOpen: true };
    goal.current = { id: item.id, isOpen: true, hadFocus: isFocusWithin(id, item.id) };
    toldEnd.current = 0;
    setFocusId(item.id);
    if (!isOpen || item.id !== id) {
      // From one article to the next is not a step for Back: it closes the
      // article, however many were read.
      if (!isOpen) steppedIn.current = true;
      changeSearch({ item: item.id }, { replace: isOpen, state: { opened: steppedIn.current } });
    }
    mark(item, { read: true });
  };

  const close = () => {
    const { id, isOpen } = at.current;
    if (!isOpen) return;
    at.current = { id, isOpen: false };
    if (id) goal.current = { id, isOpen: false, hadFocus: isFocusWithin(id) };
    // The way Back would, or Back would have a step left that changes nothing.
    if (steppedIn.current) router.history.back();
    else changeSearch({ item: undefined }, { replace: true });
    steppedIn.current = false;
  };

  /** When the reader was last told that this was the end, or 0. */
  const toldEnd = useRef(0);
  const atEnd = () => {
    const now = Date.now();
    const since = now - toldEnd.current;
    // A key that is held down must not run on through the next list.
    if (props.goOn && toldEnd.current && since > HELD_MS) return props.goOn.go();
    toldEnd.current = now;
    if (since > HELD_MS) say(props.goOn ? t.endOfListOn(props.goOn.name) : t.endOfList);
  };

  const going = useRef(false);
  const step = async (by: 1 | -1, arrive: (item: ReaderItem) => void) => {
    // Keys come faster than pages.
    if (going.current) return;
    let list = items;
    const from = list.findIndex((item) => item.id === at.current.id);
    let target = list[from < 0 ? (by === 1 ? 0 : -1) : from + by];
    if (!target && by === 1 && hasMore) {
      going.current = true;
      const loaded = await loadMore();
      going.current = false;
      // The end of the list says what went wrong.
      if (!loaded) return;
      list = loaded;
      target = list[from + 1];
    }
    if (target) arrive(target);
    else if (by === 1) atEnd();
  };

  const focus = (item: ReaderItem) => {
    // Beside an open article the list moves on its own; within one it cannot.
    close();
    at.current = { id: item.id, isOpen: false };
    goal.current = { id: item.id, isOpen: false, hadFocus: false };
    toldEnd.current = 0;
    setFocusId(item.id);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: these are what moves the page; goal says whether it was meant to
  useLayoutEffect(() => {
    // Closed by Back: the row it leaves is where the reader was.
    const to =
      goal.current ??
      (wasOpen.current && !openId && focusId
        ? { id: focusId, isOpen: false, hadFocus: false }
        : null);
    wasOpen.current = openId !== undefined;
    if (!to || to.id !== currentId || to.isOpen !== (openId !== undefined)) return;
    const row = document.querySelector<HTMLElement>(`[data-item="${to.id}"]`);
    if (!row) return;
    goal.current = null;
    row.scrollIntoView({ block: to.isOpen && mode !== "column" ? "start" : "nearest" });
    if (to.isOpen && mode === "column") window.scrollTo({ top: 0 });
    // What had the focus is no longer there, and a screen reader would start
    // over from the top of the page.
    if (to.hadFocus) {
      const next = to.isOpen
        ? document.querySelector<HTMLElement>("[data-open] [data-article]")
        : row.querySelector<HTMLElement>("a[href]");
      next?.focus({ preventScroll: true });
    }
  }, [openId, focusId, mode, items]);

  // The next body is there before it is asked for, and so is the next page.
  useEffect(() => {
    if (index < 0) return;
    const next = items[index + 1];
    if (openId && next) client.prefetchQuery(itemQuery(next.id));
    if (hasMore && index >= items.length - 10) loadMore();
  }, [index, openId, items, hasMore, loadMore, client]);

  useCommands({
    next: () => (items.length === 0 ? props.goOn?.go() : step(1, open)),
    previous: () => step(-1, open),
    focusNext: () => step(1, focus),
    focusPrevious: () => step(-1, focus),
    toggleOpen: () => {
      if (at.current.isOpen) close();
      else if (current) open(current);
    },
    close,
    pageDown: () => {
      const article = openId ? document.querySelector("[data-open] [data-article]") : null;
      if (!article) {
        const start = current ?? items[0];
        if (start) open(start);
        else props.goOn?.go();
        return;
      }
      // Short only because its text is on the way, and not read to the end.
      if (article.querySelector("[data-loading]")) return;
      if (article.getBoundingClientRect().bottom > window.innerHeight + 8) pageBy(1);
      else step(1, open);
    },
    pageUp: () => pageBy(-1),
    openOriginal: () => {
      if (!current) return;
      window.open(current.url, "_blank", "noopener,noreferrer");
      mark(current, { read: true });
    },
    toggleRead: () => current && mark(current, { read: !current.readAt }),
    toggleStar: () => current && mark(current, { starred: !current.starredAt }),
    markBelowRead: () => current && props.markBeyond(current, "below"),
    markAboveRead: () => current && props.markBeyond(current, "above"),
  });

  // The same functions on every render, so that a step redraws the two rows it
  // is about and not the thousand it is not.
  const latest = useRef({ open, close });
  useLayoutEffect(() => {
    latest.current = { open, close };
  });
  const onOpen = useCallback((item: ReaderItem) => latest.current.open(item), []);
  const onClose = useCallback(() => latest.current.close(), []);

  const rows = items.map((item, position) => {
    const before = items[position - 1];
    const heading =
      props.headings && (!before || dayOf(before.publishedAt) !== dayOf(item.publishedAt));
    const isOpen = item.id === openId;
    return (
      <Entry
        key={item.id}
        item={item}
        feeds={feeds}
        mode={mode}
        isOpen={isOpen}
        isCurrent={item.id === currentId}
        heading={heading ? dayHeading(item.publishedAt, locale) : null}
        onOpen={onOpen}
        onClose={onClose}
      />
    );
  });
  const list = (
    <>
      <ul className={cn(mode === "card" ? CARDS : "divide-y divide-border")}>{rows}</ul>
      <LoadMore active={hasMore} loadMore={loadMore} error={props.loadError ?? null} />
    </>
  );

  const alone = openItem && openItem === elsewhere && (
    <div data-open="" data-item={openItem.id} className="border-border border-b-4">
      <Article key={openItem.id} item={openItem} feeds={feeds} onClose={onClose} />
    </div>
  );

  return (
    <>
      {items.length === 0 ? (
        <>
          {alone}
          {props.empty}
        </>
      ) : mode === "column" ? (
        <div className="grid grid-cols-[minmax(18rem,24rem)_1fr]">
          <div className="sticky top-(--bar) h-[calc(100dvh-var(--bar))] overflow-y-auto border-border border-r">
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

type Goal = {
  id: string;
  /** Open, and to be read from its top; or a row, which only has to be in sight. */
  isOpen: boolean;
  /** The keyboard's focus was in what this takes the place of. */
  hadFocus: boolean;
};

function isFocusWithin(...ids: (string | null)[]): boolean {
  const entry = document.activeElement?.closest("[data-item]")?.getAttribute("data-item");
  return entry != null && ids.includes(entry);
}

/** A held key repeats faster than this, and nobody means two presses closer together. */
const HELD_MS = 300;

const CARDS = "grid grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))] gap-3 p-3";

function pageBy(direction: 1 | -1): void {
  // Less than a screen, so that the last lines read are still there.
  window.scrollBy({ top: direction * (window.innerHeight - 96) * 0.9 });
}

const Entry = memo(function Entry(props: {
  item: ReaderItem;
  feeds: ReadonlyMap<string, Source>;
  mode: Mode;
  isOpen: boolean;
  isCurrent: boolean;
  heading: string | null;
  onOpen: (item: ReaderItem) => void;
  onClose: () => void;
}) {
  const { item, feeds, mode, isOpen, isCurrent } = props;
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
          isCurrent && "shadow-[inset_3px_0_0_var(--primary)]",
          isOpen && mode === "column" && "bg-accent",
          inPlace && mode === "card" && "col-span-full rounded-lg border border-border",
        )}
      >
        {mode === "expanded" ? (
          <NearScreen>
            <Article item={item} feeds={feeds} onClose={isOpen ? props.onClose : undefined} />
          </NearScreen>
        ) : inPlace ? (
          <Article item={item} feeds={feeds} onClose={props.onClose} />
        ) : (
          <Row mode={mode} item={item} feeds={feeds} onOpen={() => props.onOpen(item)} />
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
    <div className="fixed inset-x-0 bottom-0 z-20 flex border-border border-t bg-background pb-[env(safe-area-inset-bottom)] md:hidden">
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
