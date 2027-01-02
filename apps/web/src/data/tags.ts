import type { ItemsTarget, TagOperation, TagRef } from "@tsuzuri/api";
import { MAX_TAGGED_AT_ONCE } from "@tsuzuri/api/limits";

import { t } from "../i18n.ts";
import { api, Refusal } from "./client.ts";
import { marks, showTags } from "./marks.ts";
import { loadedItems, now, queryClient, tagsQuery } from "./queries.ts";
import { send } from "./sending.ts";
import { say } from "./toast.ts";
import { undoable } from "./undo.ts";

/**
 * Changing tags. Every change ends the same way: say what it did, offer to take
 * it back, and ask which tags the articles on this page have now. After a merge
 * or an undo only the daemon knows.
 */

/** When tags were changed last, as `now()` counts. */
let changedAt = 0;

/** Asked for and not answered yet, and when. */
const looking = new Map<string, number>();

/** Ask for the tags of every article on this page that is shown as it was before. */
async function lookAgain(): Promise<void> {
  const seen = marks.get();
  const ids = loadedItems().flatMap(({ id, asked }) =>
    Math.max(asked, seen.get(id)?.tags?.at ?? 0, looking.get(id) ?? 0) < changedAt ? [id] : [],
  );
  if (ids.length === 0) return;
  const asked = now();
  for (const id of ids) looking.set(id, asked);
  // What is shown is a moment old if this fails, and right again with the next list.
  const each = [...new Set(ids)];
  for (let from = 0; from < each.length; from += MAX_TAGGED_AT_ONCE) {
    const some = each.slice(from, from + MAX_TAGGED_AT_ONCE);
    const answer = await api.tagsOf(some).catch(() => null);
    if (answer) showTags(some, answer.tags, asked);
    for (const id of some) if (looking.get(id) === asked) looking.delete(id);
  }
}

// A page of a list may have been on its way while the tags were changed.
queryClient.getQueryCache().subscribe((event) => {
  if (event.type === "updated" && event.action.type === "success" && changedAt > 0) lookAgain();
});

async function changed(): Promise<void> {
  changedAt = now();
  queryClient.invalidateQueries(tagsQuery);
  await lookAgain();
}

/** Resolves to whether it was done. */
async function perform(
  work: () => Promise<TagOperation>,
  done: (changed: number) => string,
): Promise<boolean> {
  const answer = send(work);
  const step = undoable(async () => {
    const op = await answer.then(
      (body) => body.op,
      () => null,
    );
    if (op === null) return;
    await send(() => api.undoTags(op));
    await changed();
    say(t.tagsUndone);
  });
  try {
    const { op, changed: count } = await answer;
    if (op === null) {
      step.nothing();
      say(t.tagsUnchanged);
      return true;
    }
    step.done(done(count));
    await changed();
    return true;
  } catch (error) {
    step.nothing();
    if (nameTaken(error)) throw error;
    say(`${t.failed}: ${(error as Error).message}`);
    return false;
  }
}

/** A tag to put on: one there is, or a name for a new one. */
export type Choice = { id?: string; name: string };
const refOf = ({ id, name }: Choice): TagRef => (id ? { id } : { name });

export const putTag = (target: ItemsTarget, tag: Choice) =>
  perform(
    () => api.tagItems({ target, add: [refOf(tag)] }),
    (changed) => t.tagged(tag.name, changed),
  );
export const takeTag = (target: ItemsTarget, tag: Choice) =>
  perform(
    () => api.tagItems({ target, remove: [refOf(tag)] }),
    (changed) => t.untagged(tag.name, changed),
  );
export const renameTag = (id: string, name: string) =>
  perform(
    () => api.changeTag(id, { name }),
    () => t.tagRenamed(name),
  );
export const mergeTag = (from: Required<Choice>, into: Required<Choice>) =>
  perform(
    () => api.mergeTag(from.id, into.id),
    () => t.tagMerged(from.name, into.name),
  );
export const deleteTag = (tag: Required<Choice>) =>
  perform(
    () => api.deleteTag(tag.id),
    (changed) => t.tagDeleted(tag.name, changed),
  );

/** The other tag, when a name was refused because it is that one's. */
export function nameTaken(error: unknown): Required<Choice> | null {
  if (!(error instanceof Refusal)) return null;
  return (error.error as { tag?: Required<Choice> } | null)?.tag ?? null;
}
