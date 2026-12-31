import { t } from "../i18n.ts";
import { dismissToast, say } from "./toast.ts";

/**
 * Taking back the last change to many articles, or to the tags. One step: what
 * came before it may be about articles that are long out of sight.
 */
let last: (() => Promise<void>) | null = null;

/** Say what was done, and take it back with `back` when the reader asks for it. */
export function offerUndo(text: string, back: () => Promise<void>): void {
  last = back;
  say(text, { label: t.undo, run: undo });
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
