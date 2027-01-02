import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { ItemsStatePatch, ItemsTarget } from "@tsuzuri/api";
import { ArrowUp, CheckCheck, RefreshCw } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";

import { useChangeSearch, useGo, useReaderSearch } from "../address.ts";
import { cn } from "../cn.ts";
import { run, useCommands } from "../commands.ts";
import { markMany, marks, withMarks } from "../data/marks.ts";
import {
  type List,
  listQuery,
  newestQuery,
  queryClient,
  type ReaderItem,
  sourcesQuery,
  tagsQuery,
  unreadQuery,
} from "../data/queries.ts";
import { views } from "../data/settings.ts";
import { useStore } from "../data/store.ts";
import { t } from "../i18n.ts";
import { defaultShow, type Scope, SHOWS, scopeKey, scopeParams } from "../reading/scope.ts";
import { nextUnread } from "../reading/tree.ts";
import { changeView, viewOf } from "../reading/view.ts";
import { Button } from "../ui/button.tsx";
import { useElsewhere } from "./elsewhere.ts";
import { beyond, ReadingList } from "./ReadingList.tsx";
import { LoadError } from "./states.tsx";
import { useFeeds, useScopeName, useTree } from "./subscriptions.ts";
import { TopBar } from "./TopBar.tsx";
import { ViewMenu } from "./ViewMenu.tsx";

/** Everything, a label, a feed or a tag. */
export function Reader({ scope }: { scope: Scope }) {
  // A list of its own per scope: no focus, scroll or half-loaded page carries over.
  return <ScopeReader key={scopeKey(scope)} scope={scope} />;
}

const NONE: readonly ReaderItem[] = [];

function ScopeReader({ scope }: { scope: Scope }) {
  const { show = defaultShow(scope), item: openId } = useReaderSearch();
  const changeSearch = useChangeSearch();
  const go = useGo();
  const view = viewOf(useStore(views), scope, show);
  const list: List = { scope, show, sort: view.sort };
  const feeds = useFeeds();
  const tree = useTree();
  const name = useScopeName(scope);

  const { data, error, isPending, hasNextPage, fetchNextPage, refetch } = useInfiniteQuery(
    listQuery(list),
  );
  const marked = useStore(marks);
  const items = useMemo(
    () => data?.pages.flatMap((page) => withMarks(page.items, page.asked, marked)) ?? NONE,
    [data, marked],
  );
  const loadMore = useCallback(async () => {
    // Whoever asks while a page is on its way waits for that one.
    const { data, isError } = await fetchNextPage({ cancelRefetch: false });
    if (isError) return null;
    return data?.pages.flatMap((page) => withMarks(page.items, page.asked, marks.get())) ?? NONE;
  }, [fetchNextPage]);
  const first = data?.pages[0];

  const { data: newest } = useQuery(newestQuery(list));
  const arrived =
    first !== undefined && newest != null && newest.publishedAt > (items[0]?.publishedAt ?? "");

  const refresh = () => {
    run({ do: "close" });
    window.scrollTo({ top: 0 });
    queryClient.resetQueries({ queryKey: listQuery(list).queryKey });
    queryClient.invalidateQueries({ queryKey: newestQuery(list).queryKey });
    queryClient.invalidateQueries(unreadQuery);
    queryClient.invalidateQueries(sourcesQuery);
    queryClient.invalidateQueries(tagsQuery);
  };

  // A ranked list and a starred one are not a stretch of time, so the daemon
  // cannot be told what is above or below. They are marked by their items.
  const isDated = show !== "starred" && view.sort !== "score";
  const unreadIds = (some: readonly ReaderItem[]): ItemsStatePatch => ({
    read: true,
    ids: some.flatMap((item) => (item.readAt ? [] : [item.id])),
  });

  const markBeyond = (item: ReaderItem, side: "above" | "below") => {
    if (!first) return;
    if (!isDated) {
      markMany(unreadIds(beyond(items, item, side)));
      return;
    }
    const older = (side === "below") === (view.sort === "newest");
    markMany({
      read: true,
      until: first.asOf,
      ...scopeParams(scope),
      ...(older ? { olderThan: item.id } : { newerThan: item.id }),
    });
  };

  /** What is on the page by now, for whoever waited for the daemon. */
  const showing = useRef<string | null>(null);
  const page = `${show} ${openId}`;
  useLayoutEffect(() => {
    showing.current = page;
    return () => {
      showing.current = null;
    };
  }, [page]);

  const markAll = async () => {
    if (!first) return;
    const count = await markMany(
      show === "starred"
        ? unreadIds(items)
        : { read: true, until: first.asOf, ...scopeParams(scope) },
    );
    // What was read one by one stays, to go back to. A list that was dismissed
    // as a whole is finished, unless the reader went on in it meanwhile.
    if (count && show === "unread" && showing.current === page) refresh();
  };

  const onward = tree && nextUnread(tree, scope);
  const goOn =
    show === "unread" && onward
      ? { name: onward.name, go: () => void go(onward.scope) }
      : undefined;

  useCommands({
    refresh,
    markAllRead: markAll,
    show: ({ show: next }) =>
      changeSearch({ show: next === defaultShow(scope) ? undefined : next, item: undefined }),
    mode: ({ mode }) => views.set((current) => changeView(current, scope, { mode })),
  });

  const asOf = first?.asOf;
  const isRanked = view.sort === "score";
  const everything = useMemo((): ItemsTarget | null => {
    if (asOf === undefined) return null;
    // The best of the list and not all of it, and every one of them is here.
    if (isRanked) return { ids: items.map((item) => item.id) };
    return { list: { show, ...scopeParams(scope) }, until: asOf };
  }, [asOf, isRanked, items, show, scope]);

  const elsewhere = useElsewhere(openId, first && items);
  const scoring = first?.scoring;

  return (
    <>
      <TopBar title={name} unread={tree && unreadOf(tree, scope)}>
        <div className="flex rounded-md bg-muted p-0.5">
          {SHOWS.map((choice) => (
            <button
              key={choice}
              type="button"
              aria-pressed={choice === show}
              onClick={() => run({ do: "show", show: choice })}
              className={cn(
                "h-7 cursor-pointer rounded px-2 text-muted-foreground text-xs sm:px-3 sm:text-sm",
                choice === show && "bg-background text-foreground shadow-sm",
              )}
            >
              {t.show[choice]}
            </button>
          ))}
        </div>
        <Button
          size="icon"
          title={`${t.markAllRead} (Shift+A)`}
          aria-label={t.markAllRead}
          onClick={markAll}
        >
          <CheckCheck />
        </Button>
        <Button
          size="icon"
          title={`${t.refresh} (R)`}
          aria-label={t.refresh}
          onClick={refresh}
          className="hidden sm:inline-flex"
        >
          <RefreshCw />
        </Button>
        <ViewMenu scope={scope} show={show} />
      </TopBar>

      {arrived && (
        <div className="pointer-events-none sticky top-[calc(var(--bar)+0.5rem)] z-10 -mb-8 flex justify-center">
          <Button
            variant="primary"
            className="pointer-events-auto rounded-full shadow"
            onClick={refresh}
          >
            <ArrowUp />
            {t.arrived}
          </Button>
        </div>
      )}
      {scoring && !scoring.active && (
        <p className="border-border border-b px-4 py-2 text-muted-foreground text-xs">
          {t.notRanked(scoring.reason)}
        </p>
      )}
      {error && !data ? (
        <LoadError error={error} retry={refetch} />
      ) : isPending ? (
        <p className="p-10 text-center text-muted-foreground text-sm">{t.loading}</p>
      ) : (
        <ReadingList
          // The same scope shown another way starts from the top.
          key={`${show} ${view.sort}`}
          items={items}
          elsewhere={elsewhere}
          feeds={feeds}
          mode={view.mode}
          titles={view.titles}
          headings={view.group === "date" && view.sort !== "score"}
          hasMore={hasNextPage}
          loadMore={loadMore}
          loadError={error}
          markBeyond={markBeyond}
          everything={everything}
          goOn={goOn}
          empty={
            <Empty
              text={
                show === "unread"
                  ? t.nothingUnread
                  : show === "starred"
                    ? t.nothingStarred
                    : scope.kind === "tag"
                      ? t.nothingTagged
                      : t.nothingAtAll
              }
              onward={goOn}
              hasFeeds={feeds.size > 0}
            />
          }
        />
      )}
    </>
  );
}

function unreadOf(tree: NonNullable<ReturnType<typeof useTree>>, scope: Scope): number {
  switch (scope.kind) {
    case "all":
      return tree.unread;
    case "label":
      return tree.labels.find((node) => node.label === scope.label)?.unread ?? 0;
    case "tag":
      return tree.tags.find((node) => node.tag.id === scope.id)?.unread ?? 0;
    case "feed":
      return (
        [...tree.unfiled, ...tree.labels.flatMap((node) => node.feeds)].find(
          (node) => node.feed.id === scope.id,
        )?.unread ?? 0
      );
  }
}

function Empty(props: {
  text: string;
  onward: { name: string; go: () => void } | undefined;
  hasFeeds: boolean;
}) {
  if (!props.hasFeeds) {
    return (
      <div className="px-6 py-20 text-center text-muted-foreground">
        <p>{t.noFeeds}</p>
        <pre className="mt-3 inline-block rounded-lg bg-muted px-4 py-3 text-left text-sm">
          {"tsuzuri feed add https://example.com/feed\ntsuzuri feed import subscriptions.opml"}
        </pre>
      </div>
    );
  }
  return (
    <div className="px-6 py-20 text-center text-muted-foreground">
      <p>{props.text}</p>
      {props.onward && (
        <Button variant="outline" className="mt-4" onClick={props.onward.go}>
          {t.goOn(props.onward.name)} <kbd className="text-xs">J</kbd>
        </Button>
      )}
    </div>
  );
}
