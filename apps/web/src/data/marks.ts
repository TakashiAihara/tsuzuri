import type { ItemsStatePatch, TagOnItem } from "@tsuzuri/api";

import { t } from "../i18n.ts";
import { api } from "./client.ts";
import {
  type ListData,
  now,
  queryClient,
  type ReaderItem,
  tagsQuery,
  unreadQuery,
} from "./queries.ts";
import { createStore } from "./store.ts";
import { say } from "./toast.ts";
import { undoable } from "./undo.ts";

/**
 * Reading and starring. Shown at once and sent behind it, because the next key
 * press does not wait for a server.
 *
 * What was marked here is kept beside what the daemon answered and laid over it
 * when it is shown. Written into the answers, it would be lost to one that was
 * already on its way, and a failure could only guess what to put back.
 */

export type Mark = { read?: boolean; starred?: boolean };

/** One of the two marks of one item: when it was set, or null for not set. */
type Local = {
  /** Asked for and not answered yet, oldest first. */
  waiting: readonly { value: string | null }[];
  /** What the daemon last agreed to, and when. */
  saved: { value: string | null; at: number } | null;
};
type LocalMarks = {
  read: Local;
  starred: Local;
  /** Its tags, as the daemon had them when it was asked last. See tags.ts. */
  tags?: { value: TagOnItem[]; at: number };
};

const UNTOUCHED: Local = { waiting: [], saved: null };

export const marks = createStore<ReadonlyMap<string, LocalMarks>>(new Map());

/** An answer that was asked for after a mark was saved knows better than the mark. */
function latest(local: Local, answered: string | null, asked: number): string | null {
  const waiting = local.waiting.at(-1);
  if (waiting) return waiting.value;
  return local.saved && local.saved.at > asked ? local.saved.value : answered;
}

/** The same object as long as nothing about it changed, so that its row is not drawn again. */
const drawn = new WeakMap<object, { local: LocalMarks; asked: number; result: unknown }>();

/** Items as the reader left them. `asked` is when the daemon was asked for them. */
export function withMarks<T extends Pick<ReaderItem, "id" | "readAt" | "starredAt" | "tags">>(
  items: readonly T[],
  asked: number,
  all: ReadonlyMap<string, LocalMarks>,
): T[] {
  return items.map((item) => {
    const local = all.get(item.id);
    if (!local) return item;
    const before = drawn.get(item);
    if (before?.local === local && before.asked === asked) return before.result as T;
    const result = {
      ...item,
      readAt: latest(local.read, item.readAt, asked),
      starredAt: latest(local.starred, item.starredAt, asked),
      tags: local.tags && local.tags.at > asked ? local.tags.value : item.tags,
    };
    drawn.set(item, { local, asked, result });
    return result;
  });
}

/** What tags these articles have by now. `asked` is when the daemon was asked. */
export function showTags(
  ids: Iterable<string>,
  tags: Readonly<Record<string, TagOnItem[]>>,
  asked: number,
): void {
  marks.set((current) => {
    const next = new Map(current);
    for (const id of ids) {
      const local = next.get(id) ?? { read: UNTOUCHED, starred: UNTOUCHED };
      // Answers can overtake each other.
      if (local.tags && local.tags.at > asked) continue;
      next.set(id, { ...local, tags: { value: tags[id] ?? [], at: asked } });
    }
    return next;
  });
}

function change(
  ids: Iterable<string>,
  kind: "read" | "starred",
  to: (local: Local) => Local,
): void {
  marks.set((current) => {
    const next = new Map(current);
    for (const id of ids) {
      const local = next.get(id) ?? { read: UNTOUCHED, starred: UNTOUCHED };
      next.set(id, { ...local, [kind]: to(local[kind]) });
    }
    return next;
  });
}

/** One after the other, so that read and unread in quick succession arrive in that order. */
let sending: Promise<unknown> = Promise.resolve();
export function send<T>(work: () => Promise<T>): Promise<T> {
  const result = sending.then(work);
  sending = result.catch(() => undefined);
  return result;
}

let recount: ReturnType<typeof setTimeout> | undefined;
/** Counting is the one part that costs the daemon something, so once per burst. */
function countAgain(): void {
  clearTimeout(recount);
  recount = setTimeout(() => {
    queryClient.invalidateQueries(unreadQuery);
    queryClient.invalidateQueries(tagsQuery);
  }, 400);
}

function saveRead(ids: readonly string[], isRead: boolean): void {
  if (ids.length === 0) return;
  const saved = { value: isRead ? new Date().toISOString() : null, at: now() };
  change(ids, "read", (local) => ({ ...local, saved }));
}

type Markable = Pick<ReaderItem, "id" | "readAt" | "starredAt">;

/** As it is by now. What was drawn is a moment behind when keys come fast. */
function current(item: Markable): { read: boolean; starred: boolean } {
  const local = marks.get().get(item.id);
  const is = (waiting: Local["waiting"] | undefined, drawnAs: string | null) =>
    (waiting?.length ? waiting.at(-1)?.value : drawnAs) != null;
  return {
    read: is(local?.read.waiting, item.readAt),
    starred: is(local?.starred.waiting, item.starredAt),
  };
}

export const toggleRead = (item: Markable): void => mark(item, { read: !current(item).read });
export const toggleStar = (item: Markable): void => mark(item, { starred: !current(item).starred });

export function mark(item: Markable, wanted: Mark): void {
  // Read or put back by hand is no longer a matter of undoing the many.
  if (wanted.read !== undefined) touched.add(item.id);

  const is = current(item);
  const changes = (
    [
      ["read", wanted.read, is.read],
      ["starred", wanted.starred, is.starred],
    ] as const
  ).flatMap(([kind, on, was]) =>
    on === undefined || on === was
      ? []
      : [{ kind, on, waiting: { value: on ? new Date().toISOString() : null } }],
  );
  if (changes.length === 0) return;

  for (const { kind, waiting } of changes) {
    change([item.id], kind, (local) => ({ ...local, waiting: [...local.waiting, waiting] }));
  }
  const settle = (isSaved: boolean) => {
    const at = now();
    for (const { kind, waiting } of changes) {
      change([item.id], kind, (local) => ({
        waiting: local.waiting.filter((one) => one !== waiting),
        saved: isSaved ? { value: waiting.value, at } : local.saved,
      }));
    }
  };
  const patch = Object.fromEntries(changes.map(({ kind, on }) => [kind, on]));
  send(() => api.mark(item.id, patch)).then(
    ({ story }) => {
      settle(true);
      // The daemon carries a read to the other reports of the same story.
      if (wanted.read !== undefined) saveRead(story, wanted.read);
      countAgain();
    },
    (error: Error) => {
      settle(false);
      say(`${t.failedToSave}: ${error.message}`);
    },
  );
}

/** Marked one by one since then. Taking back the many leaves these alone. */
let touched = new Set<string>();

/** The daemon takes a limited number of ids in one request. */
const UNDO_AT_ONCE = 10_000;

/**
 * Mark many read. Not shown before it is done: which items it is about is the
 * daemon's answer. Resolves to how many, or null when it failed.
 */
export async function markMany(patch: ItemsStatePatch): Promise<number | null> {
  const since = new Set<string>();
  const before = touched;
  touched = since;
  const sent = now();
  const answer = send(() => api.markMany(patch));
  const step = undoable(async () => {
    const changed = await answer.then(
      (body) => body.changed,
      () => [],
    );
    if (changed.length > 0) await unmark({ ids: changed, sent });
  });
  try {
    const { changed } = await answer;
    if (changed.length === 0) {
      step.nothing();
      // Nothing happened, so what could be taken back still can.
      for (const id of before) since.add(id);
      say(t.nothingToMark);
      return 0;
    }
    saveRead(changed, true);
    step.done(t.marked(changed.length));
    countAgain();
    return changed.length;
  } catch (error) {
    step.nothing();
    for (const id of before) since.add(id);
    say(`${t.failedToSave}: ${(error as Error).message}`);
    return null;
  }
}

/** Take back what `markMany` did. */
async function unmark(last: { ids: string[]; sent: number }): Promise<void> {
  const ids = last.ids.filter((id) => !touched.has(id));
  for (let start = 0; start < ids.length; start += UNDO_AT_ONCE) {
    const some = ids.slice(start, start + UNDO_AT_ONCE);
    await send(() => api.markMany({ read: false, ids: some, scope: "item" }));
  }
  saveRead(ids, false);
  // An article that was opened since took the other reports of its story with
  // it, and those are unread again now. Only the daemon knows which they are.
  const all = marks.get();
  for (const id of last.ids) {
    const read = touched.has(id) ? all.get(id)?.read : undefined;
    if (!read || !latest(read, null, 0)) continue;
    saveRead((await send(() => api.mark(id, { read: true }))).story, true);
  }
  // A list asked for since is missing them. One from before has them, and
  // would lose what was read in it if it were fetched again.
  await queryClient.invalidateQueries({
    queryKey: ["list"],
    predicate: ({ state }) =>
      state.fetchStatus === "fetching" ||
      ((state.data as ListData | undefined)?.pages.some((page) => page.asked > last.sent) ?? false),
  });
  countAgain();
  say(t.undone);
}
