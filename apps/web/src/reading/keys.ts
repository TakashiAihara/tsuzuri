import type { Show } from "./scope.ts";
import type { Mode } from "./view.ts";

/**
 * Keys to commands. Pure, so that what a key does is a table and not something
 * spread over components, and so that the help shows the table itself.
 *
 * The keys are Inoreader's, as docs/target-features.md lists them.
 */

export type Command =
  | { do: "next" }
  | { do: "previous" }
  | { do: "focusNext" }
  | { do: "focusPrevious" }
  | { do: "pageDown" }
  | { do: "pageUp" }
  | { do: "toggleOpen" }
  | { do: "close" }
  | { do: "openOriginal" }
  | { do: "toggleRead" }
  | { do: "toggleStar" }
  | { do: "tag" }
  | { do: "untag" }
  | { do: "select" }
  | { do: "selectAll" }
  | { do: "markAllRead" }
  | { do: "markBelowRead" }
  | { do: "markAboveRead" }
  | { do: "undo" }
  | { do: "treeNext" }
  | { do: "treePrevious" }
  | { do: "treeOpen" }
  | { do: "treeToggle" }
  | { do: "goAll" }
  | { do: "goStarred" }
  | { do: "jump"; to: "anything" | "feed" | "label" }
  | { do: "mode"; mode: Mode }
  | { do: "show"; show: Show }
  | { do: "textLarger" }
  | { do: "textSmaller" }
  | { do: "textReset" }
  | { do: "refresh" }
  | { do: "search" }
  | { do: "help" };

export type CommandName = Command["do"];

export type Section = "article" | "marks" | "tree" | "go" | "view" | "other";

type Binding = {
  /** As `chordOf` names them. Two joined by a space are pressed one after the other. */
  keys: readonly string[];
  command: Command;
  section: Section;
};

export const BINDINGS: readonly Binding[] = [
  { keys: ["j"], command: { do: "next" }, section: "article" },
  { keys: ["k"], command: { do: "previous" }, section: "article" },
  { keys: ["Space"], command: { do: "pageDown" }, section: "article" },
  { keys: ["Shift+Space"], command: { do: "pageUp" }, section: "article" },
  { keys: ["n"], command: { do: "focusNext" }, section: "article" },
  { keys: ["p"], command: { do: "focusPrevious" }, section: "article" },
  { keys: ["o", "Enter"], command: { do: "toggleOpen" }, section: "article" },
  { keys: ["Escape"], command: { do: "close" }, section: "article" },
  { keys: ["v", "b"], command: { do: "openOriginal" }, section: "article" },

  { keys: ["m"], command: { do: "toggleRead" }, section: "marks" },
  { keys: ["f", "l"], command: { do: "toggleStar" }, section: "marks" },
  { keys: ["t"], command: { do: "tag" }, section: "marks" },
  { keys: ["Shift+t"], command: { do: "untag" }, section: "marks" },
  { keys: ["x"], command: { do: "select" }, section: "marks" },
  { keys: ["Shift+s"], command: { do: "selectAll" }, section: "marks" },
  { keys: ["Shift+a"], command: { do: "markAllRead" }, section: "marks" },
  { keys: ["Shift+m"], command: { do: "markBelowRead" }, section: "marks" },
  { keys: ["Ctrl+m"], command: { do: "markAboveRead" }, section: "marks" },
  { keys: ["z"], command: { do: "undo" }, section: "marks" },

  { keys: ["Shift+j"], command: { do: "treeNext" }, section: "tree" },
  { keys: ["Shift+k"], command: { do: "treePrevious" }, section: "tree" },
  { keys: ["Shift+o"], command: { do: "treeOpen" }, section: "tree" },
  { keys: ["Shift+x"], command: { do: "treeToggle" }, section: "tree" },

  { keys: ["."], command: { do: "jump", to: "anything" }, section: "go" },
  { keys: ["g a"], command: { do: "goAll" }, section: "go" },
  { keys: ["g f"], command: { do: "goStarred" }, section: "go" },
  { keys: ["g u"], command: { do: "jump", to: "feed" }, section: "go" },
  { keys: ["g t"], command: { do: "jump", to: "label" }, section: "go" },

  { keys: ["1"], command: { do: "mode", mode: "list" }, section: "view" },
  { keys: ["2"], command: { do: "mode", mode: "expanded" }, section: "view" },
  { keys: ["3"], command: { do: "mode", mode: "column" }, section: "view" },
  { keys: ["4"], command: { do: "mode", mode: "card" }, section: "view" },
  { keys: ["5"], command: { do: "mode", mode: "magazine" }, section: "view" },
  { keys: ["6"], command: { do: "mode", mode: "pictures" }, section: "view" },
  { keys: ["Shift+1"], command: { do: "show", show: "unread" }, section: "view" },
  { keys: ["Shift+2"], command: { do: "show", show: "all" }, section: "view" },
  { keys: ["Shift+3"], command: { do: "show", show: "starred" }, section: "view" },
  { keys: ["+"], command: { do: "textLarger" }, section: "view" },
  { keys: ["-"], command: { do: "textSmaller" }, section: "view" },
  { keys: ["0"], command: { do: "textReset" }, section: "view" },

  { keys: ["r"], command: { do: "refresh" }, section: "other" },
  { keys: ["/", "\\"], command: { do: "search" }, section: "other" },
  { keys: ["h", "?"], command: { do: "help" }, section: "other" },
];

const COMMANDS = new Map(
  BINDINGS.flatMap(({ keys, command }) => keys.map((key) => [key, command] as const)),
);
const PREFIXES = new Set(
  [...COMMANDS.keys()].filter((key) => key.includes(" ")).map((key) => key.split(" ")[0]),
);

export type KeyPress = Pick<
  KeyboardEvent,
  "key" | "code" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey"
>;

/**
 * The name of what was pressed, or null when it is none of ours.
 *
 * Letters are told apart by Shift and not by the case of `key`, which Caps
 * Lock changes too. Digits go by the physical key: Shift+1 is "!" on every
 * layout, but Shift+2 is "@" on one and '"' on another. Any other character is
 * taken as typed, whatever it took to type it on this keyboard.
 */
export function chordOf(press: KeyPress): string | null {
  if (press.metaKey || press.altKey) return null;
  const modified = (key: string) =>
    `${press.ctrlKey ? "Ctrl+" : ""}${press.shiftKey ? "Shift+" : ""}${key}`;

  if (press.code === "Space") return modified("Space");
  const digit = press.code.match(/^Digit([0-9])$/)?.[1];
  if (digit !== undefined && !(press.key === "+" || press.key === "-")) return modified(digit);
  // The number pad is one of digits only while Num Lock is on.
  if (/^Numpad[0-9]$/.test(press.code) && /^[0-9]$/.test(press.key)) return modified(press.key);
  // With an input method switched on, `key` says only that it took the press.
  const letter = /^[a-z]$/i.test(press.key)
    ? press.key.toLowerCase()
    : press.key === "Process" || press.key === "Unidentified"
      ? press.code.match(/^Key([A-Z])$/)?.[1]?.toLowerCase()
      : undefined;
  if (letter !== undefined) return modified(letter);

  if (press.ctrlKey) return null;
  // The key beside it on layouts where + needs Shift.
  if (press.key === "=") return "+";
  return press.key;
}

/** What a press leads to: a command, the first half of one, or nothing. */
export type Resolution =
  | { kind: "command"; command: Command }
  | { kind: "prefix"; prefix: string }
  | { kind: "none" };

export function resolveKey(press: KeyPress, prefix: string | null): Resolution {
  const chord = chordOf(press);
  if (chord === null) return { kind: "none" };
  // A wrong second key does nothing. By itself it may do a lot: "g A" is one
  // slip away from "g a", and would mark everything read.
  const command = COMMANDS.get(prefix ? `${prefix} ${chord}` : chord);
  if (command) return { kind: "command", command };
  return PREFIXES.has(chord) ? { kind: "prefix", prefix: chord } : { kind: "none" };
}
