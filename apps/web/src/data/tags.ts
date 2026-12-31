import type { ItemsTarget, TagOperation, TagRef } from "@tsuzuri/api";

import { t } from "../i18n.ts";
import { api, Refusal } from "./client.ts";
import { send, showTags } from "./marks.ts";
import { loadedIds, now, queryClient, tagsQuery } from "./queries.ts";
import { say } from "./toast.ts";
import { offerUndo } from "./undo.ts";

/**
 * Changing tags. Every change ends the same way: say what it did, offer to take
 * it back, and ask which tags the articles on this page have now. After a merge
 * or an undo only the daemon knows.
 */

async function lookAgain(): Promise<void> {
  queryClient.invalidateQueries(tagsQuery);
  const ids = loadedIds();
  if (ids.length === 0) return;
  const asked = now();
  // What is shown is a moment old if this fails, and right again with the next list.
  const answer = await api.tagsOf(ids).catch(() => null);
  if (answer) showTags(ids, answer.tags, asked);
}

/** Resolves to whether it was done. */
async function perform(
  work: () => Promise<TagOperation>,
  done: (changed: number) => string,
): Promise<boolean> {
  try {
    const { op, changed } = await send(work);
    if (op === null) {
      say(t.tagsUnchanged);
      return true;
    }
    offerUndo(done(changed), async () => {
      await send(() => api.undoTags(op));
      await lookAgain();
      say(t.tagsUndone);
    });
    await lookAgain();
    return true;
  } catch (error) {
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
