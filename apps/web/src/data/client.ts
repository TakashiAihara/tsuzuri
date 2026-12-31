import type {
  ChangedItemsResponse,
  ItemResponse,
  ItemStatePatch,
  ItemStateResponse,
  ItemsResponse,
  ItemsStatePatch,
  RankedItemsResponse,
  SearchResponse,
  Source,
  UnreadResponse,
} from "@tsuzuri/api";

/**
 * The daemon's API, as this page uses it. The daemon serves the page too, so
 * there is no address to configure.
 */

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  // A proxy in front of the daemon answers with a page of its own.
  const body = (await response.json().catch(() => null)) as T | { error: unknown } | null;
  if (!response.ok || body === null) {
    const error = body && typeof body === "object" && "error" in body ? body.error : null;
    throw new Error(typeof error === "string" ? error : `${response.status} ${path}`);
  }
  return body as T;
}

const post = <T>(path: string, body: unknown) =>
  call<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const query = (params: Record<string, string | number | boolean | undefined>) =>
  new URLSearchParams(
    Object.entries(params).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, String(value)]],
    ),
  ).toString();

export type ListParams = {
  label?: string | undefined;
  sourceId?: string | undefined;
  unread?: boolean;
  starred?: boolean;
  sort?: "recent" | "score";
  order?: "newest" | "oldest";
  after?: string | undefined;
  limit: number;
};

export const api = {
  sources: () => call<{ sources: Source[] }>("/sources"),
  unread: () => call<UnreadResponse>("/unread"),
  items: (params: ListParams) =>
    call<ItemsResponse | RankedItemsResponse>(`/items?${query(params)}`),
  item: (id: string) => call<ItemResponse>(`/items/${id}`),
  search: (params: { q: string; label?: string; sourceId?: string; limit: number }) =>
    call<SearchResponse>(`/search?${query(params)}`),
  mark: (id: string, change: ItemStatePatch) =>
    post<ItemStateResponse>(`/items/${id}/state`, change),
  markMany: (change: ItemsStatePatch) => post<ChangedItemsResponse>("/items/state", change),
};
