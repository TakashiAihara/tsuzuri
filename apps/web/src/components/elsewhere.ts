import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { marks, withMarks } from "../data/marks.ts";
import { itemQuery, type ReaderItem } from "../data/queries.ts";
import { useStore } from "../data/store.ts";

/**
 * The open article when it is not in the list. One that was open when the page
 * was loaded again is read by now, and in no list of what is unread. `items`
 * is undefined as long as nobody can tell.
 */
export function useElsewhere(
  openId: string | undefined,
  items: readonly ReaderItem[] | undefined,
): ReaderItem | undefined {
  const marked = useStore(marks);
  const isElsewhere =
    openId !== undefined && items !== undefined && !items.some((item) => item.id === openId);
  const { data } = useQuery({ ...itemQuery(openId ?? ""), enabled: isElsewhere });
  return useMemo(() => {
    if (!isElsewhere || !data) return undefined;
    const { item, readAt, glanced, starredAt, sourceIds, imageUrl, tags, asked } = data;
    return withMarks(
      [{ ...item, readAt, glanced, starredAt, sourceIds, imageUrl, tags }],
      asked,
      marked,
    )[0];
  }, [isElsewhere, data, marked]);
}
