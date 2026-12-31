import { describe, expect, test } from "bun:test";

import type { Scope } from "./scope.ts";
import { changeView, DEFAULT_VIEW, followDefault, hasOwnView, parseViews, viewOf } from "./view.ts";

const ALL: Scope = { kind: "all" };
const NEWS: Scope = { kind: "label", label: "News" };

describe("how a list looks", () => {
  test("a scope follows the list of everything until it is given its own", () => {
    const views = changeView({}, ALL, { mode: "list" });
    expect(viewOf(views, NEWS)).toEqual({ ...DEFAULT_VIEW, mode: "list" });
    const own = changeView(views, NEWS, { mode: "card" });
    expect(viewOf(own, NEWS).mode).toBe("card");
    expect(viewOf(own, ALL).mode).toBe("list");
  });

  test("only the setting that was chosen stops following", () => {
    const views = changeView({}, NEWS, { sort: "oldest" });
    expect(viewOf(changeView(views, ALL, { mode: "list" }), NEWS)).toMatchObject({
      sort: "oldest",
      mode: "list",
    });
  });

  test("a scope can go back to following", () => {
    const views = changeView({}, NEWS, { sort: "oldest" });
    expect(hasOwnView(views, NEWS)).toBe(true);
    const back = followDefault(views, NEWS);
    expect(hasOwnView(back, NEWS)).toBe(false);
    expect(viewOf(back, NEWS)).toEqual(DEFAULT_VIEW);
  });

  test("a label and a feed of the same name are not mixed up", () => {
    const views = changeView({}, { kind: "label", label: "x" }, { mode: "card" });
    expect(viewOf(views, { kind: "feed", id: "x" }).mode).toBe(DEFAULT_VIEW.mode);
  });

  test("what cannot be read from storage is left out, and the rest is kept", () => {
    expect(
      parseViews({ all: { mode: "hologram", sort: "oldest" }, "label:a": 1, "label:b": {} }),
    ).toEqual({ all: { sort: "oldest" } });
    expect(parseViews("nonsense")).toEqual({});
    expect(parseViews(null)).toEqual({});
  });
});
