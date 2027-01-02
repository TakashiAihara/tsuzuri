import { type FetchedItem, type NormalizedItem, normalizeItem } from "@tsuzuri/core";

/**
 * The items of one fetch in the form they are stored, each with the JSON of
 * what the source delivered.
 *
 * One that cannot be normalised or serialised is left out on its own.
 */
export function normalizeFetched(
  items: FetchedItem[],
  options: { baseUrl: string; fetchedAt: Date },
): { raw: string; item: NormalizedItem }[] {
  return items.flatMap((fetched) => {
    try {
      const { delivered, ...rawItem } = fetched;
      const item = normalizeItem(rawItem, options);
      return item === null ? [] : [{ raw: JSON.stringify(delivered ?? rawItem), item }];
    } catch (error) {
      console.error(`collect skipped an item from ${options.baseUrl}:`, error);
      return [];
    }
  });
}
