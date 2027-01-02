import {
  type InfiniteData,
  infiniteQueryOptions,
  QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import type {
  ItemResponse,
  ItemSummary,
  RankedItem,
  ScoringState,
  SearchHit,
  SearchResponse,
} from "@tsuzuri/api";

import { type Scope, type Show, scopeKey, scopeParams } from "../reading/scope.ts";
import type { Sort } from "../reading/view.ts";
import { api, type ListParams } from "./client.ts";
import { gatheredSent } from "./sending.ts";

/**
 * A list keeps what it showed until it is asked for again. Were it fetched
 * again behind the reader's back, the articles just read would vanish from an
 * unread list while the next one is being looked for.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnWindowFocus: false,
      retry: 1,
      // The daemon may be on this machine or in this house. That there is no
      // internet says nothing about it.
      networkMode: "always",
    },
  },
});

let moment = 0;
/** Counts up, to tell what was asked for before a mark was saved from what was asked for after. */
export const now = (): number => ++moment;

/** One row, from a listing or from a search. */
export type ReaderItem = Pick<
  ItemSummary,
  | "id"
  | "url"
  | "title"
  | "publishedAt"
  | "summary"
  | "readAt"
  | "glanced"
  | "starredAt"
  | "sourceIds"
  | "imageUrl"
  | "tags"
> &
  Partial<Pick<ItemSummary, "author" | "publishedAtEstimated" | "clusterSize">> &
  Partial<Pick<RankedItem, "exploration">> &
  Partial<Pick<SearchHit, "snippet">>;

export type List = { scope: Scope; show: Show; sort: Sort };

const PAGE = 50;
/** A ranked list has no second page. */
const RANKED_PAGE = 200;
const SEARCH_LIMIT = 100;
const POLL_MS = 60_000;

const isRanked = (list: List) => list.sort === "score";

function listParams(list: List): Omit<ListParams, "limit"> {
  return {
    ...scopeParams(list.scope),
    ...(list.show === "starred" ? { starred: true } : { unread: list.show === "unread" }),
    ...(isRanked(list)
      ? { sort: "score" as const }
      : { sort: "recent" as const, order: list.sort === "oldest" ? "oldest" : "newest" }),
  };
}

export type ListPage = {
  items: ReaderItem[];
  asOf: string;
  scoring: ScoringState | null;
  /** The item the next page starts behind. */
  next: string | null;
  /** `now()` as it was asked for. */
  asked: number;
};
export type ListData = InfiniteData<ListPage, string | null>;

export const listQuery = (list: List) =>
  infiniteQueryOptions({
    queryKey: ["list", scopeKey(list.scope), list.show, list.sort] as const,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }): Promise<ListPage> => {
      const limit = isRanked(list) ? RANKED_PAGE : PAGE;
      // Or what was just seen would be in an unread list once more.
      if (pageParam === null) await gatheredSent();
      const asked = now();
      const body = await api.items({
        ...listParams(list),
        limit,
        after: pageParam ?? undefined,
      });
      const last = body.items.at(-1);
      return {
        items: body.items,
        asOf: body.asOf,
        scoring: "scoring" in body ? body.scoring : null,
        next: !isRanked(list) && last && body.items.length === limit ? last.id : null,
        asked,
      };
    },
    getNextPageParam: (page) => page.next,
  });

/** The newest item there is now, to tell whether a list has fallen behind. */
export const newestQuery = (list: List) =>
  queryOptions({
    queryKey: ["newest", scopeKey(list.scope), list.show, list.sort] as const,
    queryFn: async () => {
      const { items } = await api.items({ ...listParams({ ...list, sort: "newest" }), limit: 1 });
      return items[0] ?? null;
    },
    // What is new under a star or a tag, the reader put there.
    enabled: list.sort === "newest" && list.show !== "starred" && list.scope.kind !== "tag",
    refetchInterval: POLL_MS,
  });

export const searchQuery = (q: string, scope: Scope) =>
  queryOptions({
    queryKey: ["search", q, scopeKey(scope)] as const,
    queryFn: async () => {
      const asked = now();
      return { ...(await api.search({ q, ...scopeParams(scope), limit: SEARCH_LIMIT })), asked };
    },
    enabled: q !== "",
  });

export const itemQuery = (id: string) =>
  queryOptions({
    queryKey: ["item", id] as const,
    queryFn: async () => {
      const asked = now();
      return { ...(await api.item(id)), asked };
    },
  });

export const sourcesQuery = queryOptions({
  queryKey: ["sources"] as const,
  queryFn: async () => (await api.sources()).sources,
  refetchInterval: 5 * POLL_MS,
});

export const unreadQuery = queryOptions({
  queryKey: ["unread"] as const,
  queryFn: api.unread,
  refetchInterval: POLL_MS,
  refetchOnWindowFocus: "always",
});

/** The tags there are, with how much is under each. */
export const tagsQuery = queryOptions({
  queryKey: ["tags"] as const,
  queryFn: async () => (await api.tags()).tags,
  refetchInterval: 5 * POLL_MS,
});

/** Every article in a list, a search or by itself, and when the daemon was asked for it. */
export function loadedItems(): { id: string; asked: number }[] {
  type Asked = { asked: number };
  const cached = <T>(key: string) =>
    queryClient.getQueriesData<T>({ queryKey: [key] }).flatMap(([, data]) => data ?? []);
  const from = (items: readonly { id: string }[], { asked }: Asked) =>
    items.map(({ id }) => ({ id, asked }));
  return [
    ...cached<ListData>("list").flatMap((data) =>
      data.pages.flatMap((page) => from(page.items, page)),
    ),
    ...cached<SearchResponse & Asked>("search").flatMap((data) => from(data.results, data)),
    ...cached<ItemResponse & Asked>("item").flatMap((data) => from([data.item], data)),
  ];
}

/**
 * Going to a list by name asks for what is in it now. Back shows it as it was
 * left.
 */
export function fetchAnew(scope: Scope): void {
  const queryKey = ["list", scopeKey(scope)];
  queryClient.removeQueries({ queryKey, type: "inactive" });
  queryClient.resetQueries({ queryKey, type: "active" });
}
