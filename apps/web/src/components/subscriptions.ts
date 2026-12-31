import { useQuery } from "@tanstack/react-query";
import type { Source } from "@tsuzuri/api";
import { useMemo } from "react";

import { sourcesQuery, unreadQuery } from "../data/queries.ts";
import { t } from "../i18n.ts";
import type { Scope } from "../reading/scope.ts";
import { buildTree, feedName, type Tree } from "../reading/tree.ts";

export function useFeeds(): ReadonlyMap<string, Source> {
  const { data } = useQuery(sourcesQuery);
  return useMemo(() => new Map(data?.map((feed) => [feed.id, feed])), [data]);
}

/** Undefined until the subscriptions are there. The counts may come later. */
export function useTree(): Tree | undefined {
  const { data: sources } = useQuery(sourcesQuery);
  const { data: counts } = useQuery(unreadQuery);
  return useMemo(() => sources && buildTree(sources, counts), [sources, counts]);
}

export function useScopeName(scope: Scope): string {
  const feeds = useFeeds();
  switch (scope.kind) {
    case "all":
      return t.everything;
    case "label":
      return scope.label;
    case "feed": {
      const feed = feeds.get(scope.id);
      return feed ? feedName(feed) : "";
    }
  }
}
