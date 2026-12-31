import {
  type InfiniteData,
  infiniteQueryOptions,
  QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import type { ItemSummary, RankedItem, ScoringState, SearchHit } from "@tsuzuri/api";

import { type Scope, type Show, scopeKey, scopeParams } from "../reading/scope.ts";
import type { Sort } from "../reading/view.ts";
import { api, type ListParams } from "./client.ts";

/**
 * A list keeps what it showed until it is asked for again. Were it fetched
 * again behind the reader's back, the articles just read would vanish from an
 * unread list while the next one is being looked for.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: Number.POSITIVE_INFINITY, refetchOnWindowFocus: false, retry: 1 },
  },
});

/** One row, from a listing or from a search. */
export type ReaderItem = Pick<
  ItemSummary,
  | "id"
  | "url"
  | "title"
  | "publishedAt"
  | "summary"
  | "readAt"
  | "starredAt"
  | "sourceIds"
  | "imageUrl"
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

/** Starred items are listed by date only. */
const isRanked = (list: List) => list.sort === "score" && list.show !== "starred";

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
};
export type ListData = InfiniteData<ListPage, string | null>;

export const listQuery = (list: List) =>
  infiniteQueryOptions({
    queryKey: ["list", scopeKey(list.scope), list.show, list.sort] as const,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }): Promise<ListPage> => {
      const limit = isRanked(list) ? RANKED_PAGE : PAGE;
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
      };
    },
    getNextPageParam: (page) => page.next,
  });

/** The newest item there is now, to tell whether a list has fallen behind. */
export const newestQuery = (list: List) =>
  queryOptions({
    queryKey: ["newest", scopeKey(list.scope), list.show] as const,
    queryFn: async () => {
      const { items } = await api.items({ ...listParams({ ...list, sort: "newest" }), limit: 1 });
      return items[0] ?? null;
    },
    enabled: list.sort === "newest" && list.show !== "starred",
    refetchInterval: POLL_MS,
  });

export const searchQuery = (q: string, scope: Scope) =>
  queryOptions({
    queryKey: ["search", q, scopeKey(scope)] as const,
    queryFn: () => api.search({ q, ...scopeParams(scope), limit: SEARCH_LIMIT }),
    enabled: q !== "",
  });

export const itemQuery = (id: string) =>
  queryOptions({ queryKey: ["item", id] as const, queryFn: () => api.item(id) });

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
