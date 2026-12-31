import { describe, expect, test } from "bun:test";

import { BINDINGS, type KeyPress, resolveKey } from "./keys.ts";

const press = (key: string, code: string, modifiers: Partial<KeyPress> = {}): KeyPress => ({
  key,
  code,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  ...modifiers,
});
const command = (pressed: KeyPress, prefix: string | null = null) => {
  const resolution = resolveKey(pressed, prefix);
  return resolution.kind === "command" ? resolution.command : resolution.kind;
};

describe("keys", () => {
  test("no key is bound twice", () => {
    const keys = BINDINGS.flatMap((binding) => binding.keys);
    expect(keys.toSorted()).toEqual([...new Set(keys)].toSorted());
  });

  test("Caps Lock does not turn next into the next subscription", () => {
    expect(command(press("j", "KeyJ"))).toEqual({ do: "next" });
    expect(command(press("J", "KeyJ"))).toEqual({ do: "next" });
    expect(command(press("J", "KeyJ", { shiftKey: true }))).toEqual({ do: "treeNext" });
    expect(command(press("j", "KeyJ", { shiftKey: true }))).toEqual({ do: "treeNext" });
  });

  test("Shift and a digit work on any layout", () => {
    // Shift+2 gives @ on a US keyboard and " on a Japanese one.
    for (const key of ["@", '"']) {
      expect(command(press(key, "Digit2", { shiftKey: true }))).toEqual({
        do: "show",
        show: "all",
      });
    }
    expect(command(press("2", "Digit2"))).toEqual({ do: "mode", mode: "expanded" });
  });

  test("a character is taken as typed, whichever key it is on", () => {
    // ? is Shift+/ on both, + is Shift+= on a US keyboard and Shift+; on a Japanese one.
    expect(command(press("?", "Slash", { shiftKey: true }))).toEqual({ do: "help" });
    expect(command(press("+", "Equal", { shiftKey: true }))).toEqual({ do: "textLarger" });
    expect(command(press("+", "Semicolon", { shiftKey: true }))).toEqual({ do: "textLarger" });
    expect(command(press("=", "Equal"))).toEqual({ do: "textLarger" });
    expect(command(press("-", "NumpadSubtract"))).toEqual({ do: "textSmaller" });
  });

  test("letters work while a Japanese input method is switched on", () => {
    expect(command(press("Process", "KeyJ"))).toEqual({ do: "next" });
  });

  test("the browser keeps its own shortcuts", () => {
    expect(command(press("r", "KeyR", { metaKey: true }))).toBe("none");
    expect(command(press("r", "KeyR", { ctrlKey: true }))).toBe("none");
    expect(command(press("f", "KeyF", { ctrlKey: true }))).toBe("none");
    expect(command(press("1", "Digit1", { ctrlKey: true }))).toBe("none");
    expect(command(press("+", "Equal", { ctrlKey: true, shiftKey: true }))).toBe("none");
    expect(command(press("m", "KeyM", { ctrlKey: true }))).toEqual({ do: "markAboveRead" });
  });

  test("two keys in a row make one command, and a wrong second key does nothing", () => {
    expect(resolveKey(press("g", "KeyG"), null)).toEqual({ kind: "prefix", prefix: "g" });
    expect(command(press("a", "KeyA"), "g")).toEqual({ do: "goAll" });
    expect(command(press("f", "KeyF"), "g")).toEqual({ do: "goStarred" });
    expect(command(press("A", "KeyA", { shiftKey: true }), "g")).toBe("none");
    expect(command(press("g", "KeyG"), "g")).toBe("prefix");
    expect(command(press("f", "KeyF"))).toEqual({ do: "toggleStar" });
  });

  test("the number pad without Num Lock moves, as in any page", () => {
    expect(command(press("End", "Numpad1"))).toBe("none");
    expect(command(press("ArrowDown", "Numpad2"))).toBe("none");
    expect(command(press("1", "Numpad1"))).toEqual({ do: "mode", mode: "list" });
  });

  test("a modifier by itself is nothing", () => {
    expect(command(press("Shift", "ShiftLeft", { shiftKey: true }))).toBe("none");
  });
});
