import type { ItemsTarget } from "@tsuzuri/api";
import { MAX_TAGGED_AT_ONCE } from "@tsuzuri/api/limits";
import { MAX_SEARCH_TERMS } from "@tsuzuri/core/search-query";

import { t } from "../i18n.ts";
import { api } from "./client.ts";
import { createStore } from "./store.ts";
import { say } from "./toast.ts";

/**
 * Which articles were picked, to do something with all of them. By their ids,
 * also for a whole list: what is done with them may take them out of it, and
 * the next thing is meant for the same ones. Null when nobody is picking.
 */
export type Selection = {
  ids: ReadonlySet<string>;
  /** The daemon is looking up what a whole list is. */
  isFinding?: boolean;
};

export const selection = createStore<Selection | null>(null);

/** Where a range begins: the one picked last. */
let anchor: string | null = null;

const NOTHING: Selection = { ids: new Set() };

export function clearSelection(): void {
  anchor = null;
  selection.set(null);
}

/** Boxes to pick with, and nothing picked. For a screen without keys or a mouse. */
export const startSelecting = (): void => selection.set((current) => current ?? NOTHING);

/** Pick an article, or no longer. */
export function toggleSelected(id: string): void {
  anchor = id;
  selection.set((current) => {
    const ids = new Set(current?.ids);
    if (!ids.delete(id)) ids.add(id);
    return ids.size > 0 ? { ids } : null;
  });
}

/** Pick everything from the one picked last to this one, in the list as it is. */
export function selectRange(id: string, list: readonly string[]): void {
  const from = anchor === null ? -1 : list.indexOf(anchor);
  const to = list.indexOf(id);
  const range = from < 0 ? [id] : list.slice(Math.min(from, to), Math.max(from, to) + 1);
  if (from < 0) anchor = id;
  selection.set((current) => ({ ids: new Set([...(current?.ids ?? []), ...range]) }));
}

/** Pick all of a list or a search, loaded or not. */
export async function selectAll(target: ItemsTarget): Promise<void> {
  const before = selection.get();
  if (before?.isFinding) return;
  // The search looks for the first of them only, and what has those is not
  // everything with all of the words.
  if ("search" in target && target.search.q.trim().split(/\s+/).length > MAX_SEARCH_TERMS) {
    return say(t.tooManyWords(MAX_SEARCH_TERMS));
  }
  const finding: Selection = { ids: before?.ids ?? new Set(), isFinding: true };
  selection.set(finding);
  const settle = (next: Selection | null) =>
    // Not over what was picked meanwhile, nor in another list.
    selection.set((current) => (current === finding ? next : current));
  try {
    const { count, ids } = await api.find(target);
    if (!ids) say(t.tooManyToTag(count, MAX_TAGGED_AT_ONCE));
    settle(ids ? { ids: new Set(ids) } : before);
  } catch (error) {
    settle(before);
    say(`${t.failedToLoad}: ${(error as Error).message}`);
  }
}
