import type { ItemsTarget } from "@tsuzuri/api";

import type { Command } from "../reading/keys.ts";
import type { ReaderItem } from "./queries.ts";
import { createStore } from "./store.ts";

/** What lies over the page. One at a time, so opening one closes the other. */
export type Overlay =
  | { kind: "drawer" }
  | { kind: "help" }
  | { kind: "jump"; to: Extract<Command, { do: "jump" }>["to"] }
  | { kind: "tag"; on: TagSubject }
  | { kind: "tags" };

/** What the tags that are picked next are for. */
export type TagSubject = {
  /** Put them on, or take them off. */
  what: "tag" | "untag";
  target: ItemsTarget;
  /** The articles, when they are few enough to be known one by one. */
  items: readonly ReaderItem[] | null;
  /** How many there are, or null while they are being counted. */
  count: number | null;
};

export const overlay = createStore<Overlay | null>(null);
