import { parseViews } from "../reading/view.ts";
import { createStored } from "./store.ts";

/**
 * What a person set about the screen. Kept in the browser and not by the
 * daemon: the right display mode on a phone is not the right one on a desk.
 */

export const views = createStored("tsuzuri.views", parseViews);

/** Labels whose feeds show in the sidebar. */
export const expandedLabels = createStored("tsuzuri.expanded", (stored): string[] =>
  Array.isArray(stored) ? stored.filter((label) => typeof label === "string") : [],
);

export const TEXT_STEPS = [0.85, 0.925, 1, 1.1, 1.2, 1.35, 1.5] as const;
const NORMAL = TEXT_STEPS.indexOf(1);

/** An index into TEXT_STEPS. */
export const textStep = createStored("tsuzuri.text", (stored): number =>
  typeof stored === "number" && stored in TEXT_STEPS ? stored : NORMAL,
);

export function changeText(by: 1 | -1 | "reset"): void {
  textStep.set((step) =>
    by === "reset" ? NORMAL : Math.min(TEXT_STEPS.length - 1, Math.max(0, step + by)),
  );
}
