import { type Scope, type Show, scopeKey } from "./scope.ts";

/**
 * How a list looks: display mode, order and grouping, kept per scope.
 *
 * A scope that was never changed follows the list of everything, so one choice
 * made there holds everywhere, and a choice made on a label or a feed holds
 * only there. Only what was chosen is stored, setting by setting: a label that
 * was given an order still follows when the display mode changes.
 */

/** In the order of their number keys. Inoreader has the first five. */
export const MODES = ["list", "expanded", "column", "card", "magazine", "pictures"] as const;
export type Mode = (typeof MODES)[number];

export const SORTS = ["newest", "oldest", "score"] as const;
export type Sort = (typeof SORTS)[number];

export const GROUPS = ["none", "date"] as const;
export type Group = (typeof GROUPS)[number];

/** Whether a picture has its title under it, where the picture is all there is. */
export const TITLES = ["shown", "hidden"] as const;
export type Titles = (typeof TITLES)[number];

export type View = { mode: Mode; sort: Sort; group: Group; titles: Titles };
export type Views = Readonly<Record<string, Partial<View>>>;

export const DEFAULT_VIEW: View = {
  mode: "magazine",
  sort: "newest",
  group: "date",
  titles: "shown",
};

/** Starred and tagged items are listed by date only: the daemon does not rank them. */
export const sortsOf = (scope: Scope, show: Show): readonly Sort[] =>
  show === "starred" || scope.kind === "tag" ? SORTS.filter((sort) => sort !== "score") : SORTS;

export function viewOf(views: Views, scope: Scope, show: Show = "unread"): View {
  const view = { ...DEFAULT_VIEW, ...views.all, ...views[scopeKey(scope)] };
  return sortsOf(scope, show).includes(view.sort) ? view : { ...view, sort: DEFAULT_VIEW.sort };
}

export function changeView(views: Views, scope: Scope, change: Partial<View>): Views {
  const key = scopeKey(scope);
  return { ...views, [key]: { ...views[key], ...change } };
}

/** Whether a scope has settings of its own, and so does not follow. */
export function hasOwnView(views: Views, scope: Scope): boolean {
  return scope.kind !== "all" && views[scopeKey(scope)] !== undefined;
}

export function followDefault(views: Views, scope: Scope): Views {
  const { [scopeKey(scope)]: _, ...rest } = views;
  return rest;
}

/** What was stored may be from another version, or edited by hand. */
export function parseViews(stored: unknown): Views {
  if (typeof stored !== "object" || stored === null) return {};
  const views: Record<string, Partial<View>> = {};
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value !== "object" || value === null) continue;
    const { mode, sort, group, titles } = value as Record<string, unknown>;
    const view: Partial<View> = {
      ...(isOneOf(MODES, mode) ? { mode } : {}),
      ...(isOneOf(SORTS, sort) ? { sort } : {}),
      ...(isOneOf(GROUPS, group) ? { group } : {}),
      ...(isOneOf(TITLES, titles) ? { titles } : {}),
    };
    if (Object.keys(view).length > 0) views[key] = view;
  }
  return views;
}

export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return values.includes(value as T);
}
