import { useNavigate, useRouterState, useSearch } from "@tanstack/react-router";

import { overlay } from "./data/overlay.ts";
import { fetchAnew } from "./data/queries.ts";
import { ALL, defaultShow, type Scope, SHOWS, type Show } from "./reading/scope.ts";
import { isOneOf } from "./reading/view.ts";

/**
 * Addresses. All under /ui/, so that a path of the UI is never one of the API,
 * whatever the API grows.
 *
 * The open article is in the address: Back closes it, which on a phone is the
 * button people reach for, and a reload shows it again.
 */

export type ReaderSearch = {
  show?: Show | undefined;
  item?: string | undefined;
  /** Search only: what for, and within which scope. */
  q?: string | undefined;
  label?: string | undefined;
  feed?: string | undefined;
  tag?: string | undefined;
};

export function validateSearch(search: Record<string, unknown>): ReaderSearch {
  const text = (key: string) => {
    const value = search[key];
    return typeof value === "string" && value !== "" ? { [key]: value } : {};
  };
  return {
    ...(isOneOf(SHOWS, search.show) ? { show: search.show } : {}),
    ...(typeof search.item === "string" && /^[0-9a-f]{64}$/.test(search.item)
      ? { item: search.item }
      : {}),
    ...text("q"),
    ...text("label"),
    ...text("feed"),
    ...text("tag"),
  };
}

export function useReaderSearch(): ReaderSearch {
  return useSearch({ strict: false }) as ReaderSearch;
}

/** The scope a search page is restricted to. */
export function searchScope({ label, feed, tag }: ReaderSearch): Scope {
  if (tag) return { kind: "tag", id: tag };
  if (feed) return { kind: "feed", id: feed };
  if (label) return { kind: "label", label };
  return { kind: "all" };
}

/** Where a scope is read. */
export function scopeLink(scope: Scope, show?: Show) {
  const search: ReaderSearch = show && show !== defaultShow(scope) ? { show } : {};
  switch (scope.kind) {
    case "all":
      return { to: "/", search } as const;
    case "label":
      return { to: "/label/$label", params: { label: scope.label }, search } as const;
    case "feed":
      return { to: "/feed/$id", params: { id: scope.id }, search } as const;
    case "tag":
      return { to: "/tag/$id", params: { id: scope.id }, search } as const;
  }
}

/** What is being read, or null on a page that is about something else. */
export function useCurrentScope(): Scope | null {
  const params = useRouterState({ select: (state) => state.matches.at(-1) });
  switch (params?.routeId) {
    case "/":
      return ALL;
    case "/label/$label":
      return { kind: "label", label: (params.params as { label: string }).label };
    case "/feed/$id":
      return { kind: "feed", id: (params.params as { id: string }).id };
    case "/tag/$id":
      return { kind: "tag", id: (params.params as { id: string }).id };
    default:
      return null;
  }
}

/** What `useGo` does beside going, for a link that the browser follows. */
export function arrive(scope: Scope): void {
  overlay.set(null);
  fetchAnew(scope);
}

/** Go to a list, and see what is in it now. Whatever lay over the page is done with. */
export function useGo() {
  const navigate = useNavigate();
  return (scope: Scope, show?: Show) => {
    arrive(scope);
    return navigate(scopeLink(scope, show));
  };
}

/** Change what the address says beside the page it is on. */
export function useChangeSearch() {
  const navigate = useNavigate();
  return (
    change: Partial<ReaderSearch>,
    options: { replace?: boolean; state?: { opened: boolean } } = {},
  ) =>
    navigate({
      to: ".",
      search: (current: ReaderSearch) => ({ ...current, ...change }),
      ...options,
    } as never);
}
