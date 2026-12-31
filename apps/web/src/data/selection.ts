import type { ItemsTarget } from "@tsuzuri/api";

import { t } from "../i18n.ts";
import { api } from "./client.ts";
import { createStore } from "./store.ts";
import { say } from "./toast.ts";

/**
 * Which articles of the list were picked, to do something with all of them:
 * some, one by one, or everything the list is of, loaded or not. Null when
 * nobody is picking.
 */
export type Selection =
  | { kind: "some"; ids: ReadonlySet<string> }
  | { kind: "all"; target: ItemsTarget; count: number | null };

export const selection = createStore<Selection | null>(null);

/** Where a range begins: the one picked last. */
let anchor: string | null = null;

const NOTHING: Selection = { kind: "some", ids: new Set() };

export function clearSelection(): void {
  anchor = null;
  selection.set(null);
}

/** Boxes to pick with, and nothing picked. For a screen without keys or a mouse. */
export const startSelecting = (): void => selection.set((current) => current ?? NOTHING);

/**
 * Pick an article, or no longer. `loaded` is the list as far as it is there:
 * without one of "everything", what is left are the others that are.
 */
export function toggleSelected(id: string, loaded: readonly string[]): void {
  anchor = id;
  selection.set((current) => {
    const ids = new Set(current?.kind === "all" ? loaded : current?.ids);
    if (!ids.delete(id)) ids.add(id);
    return ids.size > 0 ? { kind: "some", ids } : null;
  });
}

/** Pick everything from the one picked last to this one. */
export function selectRange(id: string, loaded: readonly string[]): void {
  const from = anchor === null ? -1 : loaded.indexOf(anchor);
  const to = loaded.indexOf(id);
  if (from < 0 || to < 0) {
    if (!isSelected(selection.get(), id)) toggleSelected(id, loaded);
    return;
  }
  selection.set((current) => ({
    kind: "some",
    ids: new Set([
      ...(current?.kind === "some" ? current.ids : []),
      ...loaded.slice(Math.min(from, to), Math.max(from, to) + 1),
    ]),
  }));
}

export async function selectAll(target: ItemsTarget): Promise<void> {
  const mine: Selection = { kind: "all", target, count: null };
  selection.set(mine);
  try {
    const { count } = await api.count(target);
    selection.set((current) => (current === mine ? { ...mine, count } : current));
  } catch (error) {
    selection.set((current) => (current === mine ? null : current));
    say(`${t.failedToLoad}: ${(error as Error).message}`);
  }
}

export function isSelected(current: Selection | null, id: string): boolean {
  if (current?.kind === "some") return current.ids.has(id);
  // A search shows more than the articles that hold every word, and does not
  // say which those are.
  return current !== null && !("search" in current.target);
}
