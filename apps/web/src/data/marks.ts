import type { ItemResponse, ItemsStatePatch, SearchResponse } from "@tsuzuri/api";

import { t } from "../i18n.ts";
import { api } from "./client.ts";
import { type ListData, queryClient, type ReaderItem, unreadQuery } from "./queries.ts";
import { dismissToast, say } from "./toast.ts";

/**
 * Reading and starring. Shown at once and sent behind it, because the next key
 * press does not wait for a server.
 */

export type Mark = { read?: boolean; starred?: boolean };

type Marked = { readAt: string | null; starredAt: string | null };

/** Change the items in everything that shows them. */
function show(ids: ReadonlySet<string>, change: (item: Marked) => Partial<Marked>): void {
  const apply = <T extends Marked & { id: string }>(item: T): T =>
    ids.has(item.id) ? { ...item, ...change(item) } : item;

  queryClient.setQueriesData<ListData>(
    { queryKey: ["list"] },
    (data) =>
      data && {
        ...data,
        pages: data.pages.map((page) =>
          page.items.some((item) => ids.has(item.id))
            ? { ...page, items: page.items.map(apply) }
            : page,
        ),
      },
  );
  queryClient.setQueriesData<SearchResponse>(
    { queryKey: ["search"] },
    (data) => data && { ...data, results: data.results.map(apply) },
  );
  for (const id of ids) {
    queryClient.setQueryData<ItemResponse>(
      ["item", id],
      (data) => data && { ...data, ...change(data) },
    );
  }
}

/** One after the other, so that read and unread in quick succession arrive in that order. */
let sending: Promise<unknown> = Promise.resolve();
function send<T>(work: () => Promise<T>): Promise<T> {
  const result = sending.then(work);
  sending = result.catch(() => undefined);
  return result;
}

let recount: ReturnType<typeof setTimeout> | undefined;
/** Counting is the one part that costs the daemon something, so once per burst. */
function countAgain(): void {
  clearTimeout(recount);
  recount = setTimeout(() => queryClient.invalidateQueries(unreadQuery), 400);
}

export function mark(item: Pick<ReaderItem, "id" | "readAt" | "starredAt">, change: Mark): void {
  const now = new Date().toISOString();
  const before = { readAt: item.readAt, starredAt: item.starredAt };
  const ids = new Set([item.id]);
  show(ids, () => ({
    ...(change.read === undefined ? {} : { readAt: change.read ? now : null }),
    ...(change.starred === undefined ? {} : { starredAt: change.starred ? now : null }),
  }));
  send(() => api.mark(item.id, change)).then(countAgain, (error: Error) => {
    show(ids, () => ({
      ...(change.read === undefined ? {} : { readAt: before.readAt }),
      ...(change.starred === undefined ? {} : { starredAt: before.starredAt }),
    }));
    say(`${t.failedToSave}: ${error.message}`);
  });
}

/** What the last change to many items touched, for taking it back. */
let undoable: string[] | null = null;

/** The daemon takes a limited number of ids in one request. */
const UNDO_AT_ONCE = 10_000;

/**
 * Mark many read. Not shown before it is done: which items it is about is the
 * daemon's answer. Resolves to how many, or null when it failed.
 */
export async function markMany(change: ItemsStatePatch): Promise<number | null> {
  try {
    const { changed } = await send(() => api.markMany(change));
    const now = new Date().toISOString();
    show(new Set(changed), () => ({ readAt: now }));
    if (changed.length === 0) {
      say(t.nothingToMark);
    } else {
      undoable = changed;
      say(t.marked(changed.length), { label: t.undo, run: undo });
      countAgain();
    }
    return changed.length;
  } catch (error) {
    say(`${t.failedToSave}: ${(error as Error).message}`);
    return null;
  }
}

export async function undo(): Promise<void> {
  const ids = undoable;
  if (!ids) return say(t.nothingToUndo);
  undoable = null;
  dismissToast();
  try {
    for (let start = 0; start < ids.length; start += UNDO_AT_ONCE) {
      const some = ids.slice(start, start + UNDO_AT_ONCE);
      await send(() => api.markMany({ read: false, ids: some, scope: "item" }));
    }
    show(new Set(ids), () => ({ readAt: null }));
    // Lists fetched since are missing them.
    await queryClient.invalidateQueries({ queryKey: ["list"] });
    countAgain();
    say(t.undone);
  } catch (error) {
    undoable = ids;
    say(`${t.failedToSave}: ${(error as Error).message}`);
  }
}
