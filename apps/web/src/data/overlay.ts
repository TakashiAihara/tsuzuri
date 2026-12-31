import type { Command } from "../reading/keys.ts";
import { createStore } from "./store.ts";

/** What lies over the page. One at a time, so opening one closes the other. */
export type Overlay =
  | { kind: "drawer" }
  | { kind: "help" }
  | { kind: "jump"; to: Extract<Command, { do: "jump" }>["to"] };

export const overlay = createStore<Overlay | null>(null);
