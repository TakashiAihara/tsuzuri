import { useEffect, useLayoutEffect, useRef } from "react";

import { type Command, type CommandName, resolveKey } from "./reading/keys.ts";

/**
 * From a command to whoever carries it out. Keys and buttons both end here, so
 * a button cannot do something its key does not.
 */

export type Handlers = {
  [Name in CommandName]?: (command: Extract<Command, { do: Name }>) => void;
};

const mounted: { current: Handlers }[] = [];

/**
 * Carry out these commands while mounted. The latest component to mount goes
 * first, and one that is only a fallback goes last: it is there on every page,
 * and a page may know better.
 */
export function useCommands(handlers: Handlers, role: "page" | "fallback" = "page"): void {
  const ref = useRef(handlers);
  useLayoutEffect(() => {
    ref.current = handlers;
  });
  useEffect(() => {
    if (role === "fallback") mounted.push(ref);
    else mounted.unshift(ref);
    return () => {
      mounted.splice(mounted.indexOf(ref), 1);
    };
  }, [role]);
}

let held = false;
/** Whether the command being carried out comes from a key that is held down. */
export const isHeld = (): boolean => held;

export function run(command: Command): void {
  const handler = mounted.find((handlers) => handlers.current[command.do])?.current[command.do];
  (handler as ((command: Command) => void) | undefined)?.(command);
}

/** How long the second key of "g a" may take. */
const PREFIX_MS = 1_500;

/** Holding these down would undo what the first press did, or do it to the next article. */
const ONCE = new Set<CommandName>([
  ...(["toggleRead", "toggleStar", "toggleOpen", "openOriginal"] as const),
  ...(["markAllRead", "markBelowRead", "markAboveRead", "undo"] as const),
  ...(["tag", "untag", "select", "selectAll"] as const),
]);

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

/**
 * On a dialog or a menu, which has keys of its own. Of ours only those work
 * there that are about what it shows: the subscriptions, or tags that are
 * changed in it. An article cannot carry this: sanitize() leaves no data
 * attributes.
 */
export type Shows = "subscriptions" | "tags" | "other";
export const ownKeys = (shows: Shows = "other") => ({ "data-own-keys": shows });
const UNDO = new Set<CommandName>(["undo"]);
const TREE = new Set<CommandName>(["treeNext", "treePrevious", "treeOpen", "treeToggle"]);

export function useKeyboard(): void {
  useEffect(() => {
    let prefix: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || MODIFIERS.has(event.key)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.matches("input:not([type=checkbox]), textarea, select, [contenteditable]")) {
        if (event.key === "Escape") target.blur();
        return;
      }
      const over = document.querySelector<HTMLElement>("[data-own-keys]")?.dataset.ownKeys;
      if (over === "other") return;
      // Someone who tabbed to a button, a link or a player means that one.
      if (event.key === "Enter" && target?.matches("button, summary, a[href]")) return;
      if (event.key === " " && target?.matches("button, summary, video, audio, input")) return;

      const resolution = resolveKey(event, prefix);
      prefix = null;
      clearTimeout(timer);
      if (resolution.kind === "none") return;
      const theirs = over === "tags" ? UNDO : TREE;
      if (over && !(resolution.kind === "command" && theirs.has(resolution.command.do))) return;
      event.preventDefault();
      if (resolution.kind === "prefix") {
        prefix = resolution.prefix;
        timer = setTimeout(() => {
          prefix = null;
        }, PREFIX_MS);
        return;
      }
      if (event.repeat && ONCE.has(resolution.command.do)) return;
      held = event.repeat;
      try {
        run(resolution.command);
      } finally {
        held = false;
      }
    };

    // A click leaves the focus on the button or the box, and Space would press it again
    // instead of scrolling. A click made from the keyboard has no detail.
    const onClick = (event: MouseEvent) => {
      const active = document.activeElement;
      if (
        event.detail > 0 &&
        active instanceof HTMLElement &&
        active.matches("button, a, [type=checkbox]")
      ) {
        active.blur();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("click", onClick);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("click", onClick);
    };
  }, []);
}
