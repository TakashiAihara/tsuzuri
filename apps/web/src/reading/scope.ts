/**
 * What is being read: a scope (everything, a label, a feed, a tag), and which of its
 * items are shown. The two together name one list, and the address bar holds
 * them, so a list can be bookmarked and Back leads to it.
 */

export type Scope =
  | { kind: "all" }
  | { kind: "label"; label: string }
  | { kind: "feed"; id: string }
  | { kind: "tag"; id: string };

export const SHOWS = ["unread", "all", "starred"] as const;
export type Show = (typeof SHOWS)[number];

export const ALL: Scope = { kind: "all" };

/** What a list shows unless it is told. What was put under a tag was kept to come back to. */
export const defaultShow = (scope: Scope): Show => (scope.kind === "tag" ? "all" : "unread");

/** A stable name for a scope, for settings and caches kept per scope. */
export function scopeKey(scope: Scope): string {
  switch (scope.kind) {
    case "all":
      return "all";
    case "label":
      return `label:${scope.label}`;
    case "feed":
      return `feed:${scope.id}`;
    case "tag":
      return `tag:${scope.id}`;
  }
}

export const sameScope = (a: Scope, b: Scope): boolean => scopeKey(a) === scopeKey(b);

/** How the API is told about a scope, wherever it takes one. */
export function scopeParams(scope: Scope): {
  label?: string;
  sourceId?: string;
  tag?: string;
} {
  switch (scope.kind) {
    case "all":
      return {};
    case "label":
      return { label: scope.label };
    case "feed":
      return { sourceId: scope.id };
    case "tag":
      return { tag: scope.id };
  }
}
