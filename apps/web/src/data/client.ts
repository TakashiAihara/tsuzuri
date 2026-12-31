import type {
  ChangedItemsResponse,
  ItemResponse,
  ItemStatePatch,
  ItemStateResponse,
  ItemsCount,
  ItemsResponse,
  ItemsStatePatch,
  ItemsTarget,
  RankedItemsResponse,
  SearchResponse,
  Source,
  TagItemsRequest,
  TagOperation,
  TagPatch,
  TagsOfItems,
  TagsResponse,
  UnreadResponse,
} from "@tsuzuri/api";

/**
 * The daemon's API, as this page uses it. The daemon serves the page too, so
 * there is no address to configure.
 */

/** The daemon said no. */
export class Refusal extends Error {
  constructor(
    message: string,
    /** What it said, which for some refusals is more than words. */
    readonly error: unknown,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  // A proxy in front of the daemon answers with a page of its own.
  const body = (await response.json().catch(() => null)) as T | { error: unknown } | null;
  if (!response.ok || body === null) {
    const error = body && typeof body === "object" && "error" in body ? body.error : null;
    const said =
      typeof error === "string" ? error : (error as { message?: unknown } | null)?.message;
    throw new Refusal(typeof said === "string" ? said : `${response.status} ${path}`, error);
  }
  return body as T;
}

const post = <T>(path: string, body: unknown, method = "POST") =>
  call<T>(path, {
    method,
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
  tag?: string | undefined;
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
  search: (params: { q: string; label?: string; sourceId?: string; tag?: string; limit: number }) =>
    call<SearchResponse>(`/search?${query(params)}`),
  mark: (id: string, change: ItemStatePatch) =>
    post<ItemStateResponse>(`/items/${id}/state`, change),
  markMany: (change: ItemsStatePatch) => post<ChangedItemsResponse>("/items/state", change),

  tags: () => call<TagsResponse>("/tags"),
  tagsOf: (ids: string[]) => post<TagsOfItems>("/tags/of-items", { ids }),
  count: (target: ItemsTarget) => post<ItemsCount>("/items/count", { target }),
  tagItems: (request: TagItemsRequest) => post<TagOperation>("/items/tags", request),
  changeTag: (id: string, change: TagPatch) => post<TagOperation>(`/tags/${id}`, change, "PATCH"),
  mergeTag: (id: string, into: string) => post<TagOperation>(`/tags/${id}/merge`, { into }),
  deleteTag: (id: string) => call<TagOperation>(`/tags/${id}`, { method: "DELETE" }),
  undoTags: (op: string) => post<TagOperation>(`/tag-ops/${op}/undo`, {}),
};
