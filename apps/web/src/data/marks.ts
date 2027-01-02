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
import { gather, gatheredSent, handOver, send } from "./sending.ts";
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

/** When a mark was set, or null for not set. A read may be no more than a glance. */
type Value = { value: string | null; glanced?: boolean };
/** One of the two marks of one item. */
type Local = {
  /** Asked for and not answered yet, oldest first. */
  waiting: readonly Value[];
  /** What the daemon last agreed to, and when. */
  saved: (Value & { at: number }) | null;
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
function latest(local: Local, answered: Value, asked: number): Value {
  const waiting = local.waiting.at(-1);
  if (waiting) return waiting;
  return local.saved && local.saved.at > asked ? local.saved : answered;
}

/** The same object as long as nothing about it changed, so that its row is not drawn again. */
const drawn = new WeakMap<object, { local: LocalMarks; asked: number; result: unknown }>();

/** Items as the reader left them. `asked` is when the daemon was asked for them. */
export function withMarks<T extends Markable & Pick<ReaderItem, "tags">>(
  items: readonly T[],
  asked: number,
  all: ReadonlyMap<string, LocalMarks>,
): T[] {
  return items.map((item) => {
    const local = all.get(item.id);
    if (!local) return item;
    const before = drawn.get(item);
    if (before?.local === local && before.asked === asked) return before.result as T;
    const read = latest(local.read, { value: item.readAt, glanced: item.glanced }, asked);
    const result = {
      ...item,
      readAt: read.value,
      glanced: read.glanced ?? false,
      starredAt: latest(local.starred, { value: item.starredAt }, asked).value,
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

let recount: ReturnType<typeof setTimeout> | undefined;
/** Counting is the one part that costs the daemon something, so once per burst. */
function countAgain(): void {
  clearTimeout(recount);
  recount = setTimeout(() => {
    queryClient.invalidateQueries(unreadQuery);
    queryClient.invalidateQueries(tagsQuery);
  }, 400);
}

function saveRead(ids: readonly string[], isRead: boolean, glanced = false): void {
  if (ids.length === 0) return;
  const saved = { value: isRead ? new Date().toISOString() : null, glanced, at: now() };
  change(ids, "read", (local) => ({ ...local, saved }));
}

type Markable = Pick<ReaderItem, "id" | "readAt" | "glanced" | "starredAt">;

/** As it is by now. What was drawn is a moment behind when keys come fast. */
function current(item: Markable): { read: boolean; glanced: boolean; starred: boolean } {
  const local = marks.get().get(item.id);
  const read = local?.read.waiting.at(-1) ?? { value: item.readAt, glanced: item.glanced };
  const starred = local?.starred.waiting.at(-1) ?? { value: item.starredAt };
  return {
    read: read.value !== null,
    glanced: read.glanced ?? false,
    starred: starred.value !== null,
  };
}

export const toggleRead = (item: Markable): void => mark(item, { read: !current(item).read });
export const toggleStar = (item: Markable): void => mark(item, { starred: !current(item).starred });

export function mark(item: Markable, wanted: Mark): void {
  // Read or put back by hand is no longer a matter of undoing the many.
  if (wanted.read !== undefined) touched.add(item.id);

  const is = current(item);
  // Glanced at is not read yet for whoever opens it.
  const isRead = is.read && !(is.glanced && wanted.read);
  const changes = (
    [
      ["read", wanted.read, isRead],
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

/** How long glances are gathered before they are sent as one change. */
const GATHER_MS = 5_000;
/** Shown as read, and not sent yet. */
let glances: { ids: string[]; waiting: Value } | null = null;
/**
 * The glances that can still be taken back: what passed by, and the other
 * reports of its stories that the daemon marked along with it.
 */
type Passed = { seen: Set<string>; along: Set<string> };
let passed: Passed = { seen: new Set(), along: new Set() };

/**
 * Their pictures were on the screen in a list that is for looking through.
 * That makes them read, but not opened. Hundreds of them pass in a minute, and
 * each change may be an object in storage, so they are sent together.
 */
export function glance(items: readonly Markable[]): void {
  const unread = items.filter((item) => !current(item).read);
  if (unread.length === 0) return;
  const ids = unread.map((item) => item.id);
  glances ??= { ids: [], waiting: { value: new Date().toISOString(), glanced: true } };
  const { waiting } = glances;
  for (const id of ids) {
    glances.ids.push(id);
    passed.seen.add(id);
  }
  change(ids, "read", (local) => ({ ...local, waiting: [...local.waiting, waiting] }));
  gather(sendGlances, GATHER_MS);
}

async function sendGlances(): Promise<void> {
  const gathered = glances;
  if (!gathered) return;
  glances = null;
  const { ids, waiting } = gathered;
  const { seen, along } = passed;
  const settle = (isSaved: boolean) => {
    const at = now();
    change(ids, "read", (local) => ({
      waiting: local.waiting.filter((one) => one !== waiting),
      saved: isSaved ? { ...waiting, at } : local.saved,
    }));
  };
  try {
    const { changed } = await send(() => api.markMany({ read: true, glanced: true, ids }));
    settle(true);
    const marked = new Set(changed);
    // Read already, in another tab say: not this glance's to take back.
    for (const id of ids) if (!marked.delete(id)) seen.delete(id);
    saveRead([...marked], true, true);
    for (const id of marked) along.add(id);
    countAgain();
  } catch (error) {
    settle(false);
    say(`${t.failedToSave}: ${(error as Error).message}`);
  }
}

/** Whether an item is read by a glance and nothing more: not opened since, nor made unread. */
const isGlance = (id: string): boolean => {
  const read = marks.get().get(id)?.read;
  const { value, glanced } = read ? latest(read, { value: null }, 0) : { value: null };
  return value !== null && glanced === true;
};

/** How many of what passed by taking it back would make unread again. */
export const countGlances = (): number => [...passed.seen].filter(isGlance).length;

/** From here on, what was glanced at before stays read. */
export function keepGlances(): void {
  handOver();
  passed = { seen: new Set(), along: new Set() };
}

/** Make unread what only passed by since `keepGlances`. What was opened stays read. */
export async function takeBackGlances(): Promise<void> {
  await gatheredSent();
  const { seen, along } = passed;
  const ids = [...seen, ...along].filter(isGlance);
  if (ids.length === 0) return say(t.nothingToUndo);
  try {
    await markUnread(ids);
  } catch (error) {
    return say(`${t.failedToUndo}: ${(error as Error).message}`);
  }
  countAgain();
  say(t.undone);
}

async function markUnread(ids: readonly string[]): Promise<void> {
  for (let start = 0; start < ids.length; start += UNDO_AT_ONCE) {
    const some = ids.slice(start, start + UNDO_AT_ONCE);
    await send(() => api.markMany({ read: false, ids: some, scope: "item" }));
  }
  saveRead(ids, false);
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
  await markUnread(ids);
  // An article that was opened since took the other reports of its story with
  // it, and those are unread again now. Only the daemon knows which they are.
  const all = marks.get();
  for (const id of last.ids) {
    const read = touched.has(id) ? all.get(id)?.read : undefined;
    if (!read || !latest(read, { value: null }, 0).value) continue;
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
