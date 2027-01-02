import { t } from "../i18n.ts";
import { dismissToast, say } from "./toast.ts";

/**
 * Taking back the last change to many articles, or to the tags. One step: what
 * came before it may be about articles that are long out of sight.
 */
let last: Step | null = null;

interface Step {
  back: () => Promise<void>;
  /** What could be taken back before it, for as long as it may come to nothing. */
  before: Step | null;
  cameToNothing: boolean;
}

/** The step itself or, of those that came to nothing, the one before. */
function real(step: Step | null): Step | null {
  while (step?.cameToNothing) step = step.before;
  return step;
}

/**
 * Note how to take back a change that is being sent. From here on that is what
 * undoing is about: a key pressed before the daemon has answered means this
 * change and not the one before it, so `back` has to wait for the answer.
 */
export function undoable(back: () => Promise<void>) {
  const step: Step = { back, before: last, cameToNothing: false };
  last = step;
  return {
    /** It is done: say so, and offer to take it back unless something came after it. */
    done: (text: string) => {
      step.before = null;
      say(text, last === step ? { label: t.undo, run: undo } : undefined);
    },
    /** Nothing came of it, so what could be taken back before still can. */
    nothing: () => {
      step.cameToNothing = true;
      last = real(last);
    },
  };
}

/**
 * What undoing is about while there is nothing else to take back: something
 * that goes on by itself, which must not get in the way of what was done on
 * purpose.
 */
let standing: (() => Promise<void>) | null = null;

/** Returns how to end it. */
export function standBy(back: () => Promise<void>): () => void {
  standing = back;
  return () => {
    if (standing === back) standing = null;
  };
}

export async function undo(): Promise<void> {
  const step = last;
  if (!step) {
    if (!standing) return say(t.nothingToUndo);
    dismissToast();
    return standing();
  }
  last = null;
  dismissToast();
  try {
    await step.back();
    if (step.cameToNothing) last ??= real(step);
  } catch (error) {
    // Not over something that was done meanwhile.
    last ??= step;
    say(`${t.failedToUndo}: ${(error as Error).message}`);
  }
}
