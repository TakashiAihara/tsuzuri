import { useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { type FormEvent, useEffect, useRef } from "react";

import { searchScope, useChangeSearch, useReaderSearch } from "../address.ts";
import { useCommands } from "../commands.ts";
import { markMany, marks, withMarks } from "../data/marks.ts";
import {
  queryClient,
  type ReaderItem,
  searchQuery,
  sourcesQuery,
  unreadQuery,
} from "../data/queries.ts";
import { clearSelection } from "../data/selection.ts";
import { views } from "../data/settings.ts";
import { useStore } from "../data/store.ts";
import { t } from "../i18n.ts";
import { ALL, scopeKey, scopeParams } from "../reading/scope.ts";
import { changeView, viewOf } from "../reading/view.ts";
import { Button } from "../ui/button.tsx";
import { useElsewhere } from "./elsewhere.ts";
import { beyond, ReadingList } from "./ReadingList.tsx";
import { LoadError } from "./states.tsx";
import { useFeeds, useScopeName } from "./subscriptions.ts";
import { TopBar } from "./TopBar.tsx";
import { ViewMenu } from "./ViewMenu.tsx";

export function SearchPage() {
  const address = useReaderSearch();
  const q = address.q ?? "";
  const scope = searchScope(address);
  const scopeName = useScopeName(scope);
  const changeSearch = useChangeSearch();
  const feeds = useFeeds();
  const view = viewOf(useStore(views), ALL);
  const input = useRef<HTMLInputElement>(null);
  const { data, error, isFetching, refetch } = useQuery(searchQuery(q, scope));
  const marked = useStore(marks);
  const items: readonly ReaderItem[] = data ? withMarks(data.results, data.asked, marked) : [];
  const elsewhere = useElsewhere(address.item, data && items);

  // Arriving without a question means to ask one.
  useEffect(() => {
    if (!q) input.current?.focus();
  }, [q]);

  const markItems = (some: readonly ReaderItem[]) =>
    markMany({ read: true, ids: some.flatMap((item) => (item.readAt ? [] : [item.id])) });

  useCommands({
    search: () => {
      input.current?.focus();
      input.current?.select();
    },
    refresh: () => {
      // What was picked may not be among the new results.
      clearSelection();
      refetch();
      queryClient.invalidateQueries(sourcesQuery);
      queryClient.invalidateQueries(unreadQuery);
    },
    markAllRead: () => markItems(items),
    mode: ({ mode }) => views.set((current) => changeView(current, ALL, { mode })),
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = String(new FormData(event.currentTarget).get("q") ?? "").trim();
    // From here on the keys go through the results.
    input.current?.blur();
    if (next !== q) changeSearch({ q: next || undefined, item: undefined });
  };

  return (
    <>
      <TopBar title={q ? `${t.search}: ${q}` : t.search}>
        <ViewMenu scope={ALL} modeOnly />
      </TopBar>
      <search>
        <form
          onSubmit={submit}
          className="flex items-center gap-2 border-border border-b px-3 py-3 md:px-4"
        >
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            // A new question from the address, and not from typing, fills the box.
            key={q}
            ref={input}
            type="search"
            name="q"
            defaultValue={q}
            placeholder={scope.kind === "all" ? t.searchPlaceholder : t.searchIn(scopeName)}
            aria-label={t.search}
            enterKeyHint="search"
            className="h-9 min-w-0 grow bg-transparent text-base outline-none placeholder:text-muted-foreground"
          />
        </form>
      </search>
      {scope.kind !== "all" && (
        <p className="flex items-center gap-2 px-4 pt-2 text-muted-foreground text-sm">
          {t.searchIn(scopeName)}
          <Button
            onClick={() => changeSearch({ label: undefined, feed: undefined, tag: undefined })}
          >
            {t.searchEverywhere}
          </Button>
        </p>
      )}
      {data?.mode === "text-only" && data.reason && (
        <p className="px-4 pt-2 text-muted-foreground text-xs">{t.textOnly(data.reason)}</p>
      )}
      {error ? (
        <LoadError error={error} retry={refetch} />
      ) : !q ? (
        <p className="p-10 text-center text-muted-foreground text-sm">{t.searchHint}</p>
      ) : !data ? (
        isFetching && <p className="p-10 text-center text-muted-foreground text-sm">{t.loading}</p>
      ) : (
        <ReadingList
          key={`${scopeKey(scope)} ${q}`}
          items={items}
          elsewhere={elsewhere}
          feeds={feeds}
          mode={view.mode}
          titles={view.titles}
          // Best match first, so a day is no stretch of the list.
          headings={false}
          hasMore={false}
          loadMore={async () => items}
          everything={{ search: { q, ...scopeParams(scope) }, until: data.asOf }}
          markBeyond={(item, side) => markItems(beyond(items, item, side))}
          empty={<p className="p-10 text-center text-muted-foreground text-sm">{t.noMatches(q)}</p>}
        />
      )}
    </>
  );
}
