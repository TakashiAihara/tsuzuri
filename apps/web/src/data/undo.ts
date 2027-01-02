import { t } from "../i18n.ts";
import { dismissToast, say } from "./toast.ts";

/**
 * Taking back the last change to many articles, or to the tags. One step: what
 * came before it may be about articles that are long out of sight.
 */
let last: (() => Promise<void>) | null = null;

/**
 * Note how to take back a change that is being sent. From here on that is what
 * undoing is about: a key pressed before the daemon has answered means this
 * change and not the one before it, so `back` has to wait for the answer.
 */
export function undoable(back: () => Promise<void>) {
  const before = last;
  last = back;
  return {
    /** It is done: say so, and offer to take it back unless something came after it. */
    done: (text: string) => {
      say(text, last === back ? { label: t.undo, run: undo } : undefined);
    },
    /** Nothing came of it, so what could be taken back before still can. */
    nothing: () => {
      if (last === back) last = before;
    },
  };
}

export async function undo(): Promise<void> {
  const back = last;
  if (!back) return say(t.nothingToUndo);
  last = null;
  dismissToast();
  try {
    await back();
  } catch (error) {
    // Not over something that was done meanwhile.
    last ??= back;
    say(`${t.failedToUndo}: ${(error as Error).message}`);
  }
}
