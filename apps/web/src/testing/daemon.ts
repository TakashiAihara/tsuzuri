import type { ItemStatePatch, ItemSummary, ItemsStatePatch, Source } from "@tsuzuri/api";

/**
 * As much of the daemon as the UI needs, in memory. What the real one answers
 * is pinned by apps/daemon/src/reading.test.ts and api.contract.test.ts.
 */
export function createFakeDaemon(options: { sources: Source[]; items: ItemSummary[] }) {
  const { sources, items } = options;
  /** Every change it was asked for, in order. */
  const changes: { path: string; body: unknown }[] = [];
  let failing = false;
  let listsFail = false;
  const held: { lists?: Promise<void> | undefined; changes?: Promise<void> | undefined } = {};
  const hold = (what: keyof typeof held) => (): (() => void) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    held[what] = promise;
    return () => {
      held[what] = undefined;
      resolve();
    };
  };

  const inScope = (item: ItemSummary, scope: { label?: string | null; sourceId?: string | null }) =>
    item.sourceIds.some((id) => {
      if (scope.sourceId) return id === scope.sourceId;
      return !scope.label || sources.find((s) => s.id === id)?.labels.includes(scope.label);
    });

  function answer(method: string, url: URL, body: unknown): unknown {
    const params = url.searchParams;
    if (method === "POST") {
      changes.push({ path: url.pathname, body });
      if (failing) throw new Error("the disk is full");
    }
    if (url.pathname === "/sources") return { sources };
    if (url.pathname === "/unread") {
      const unread = items.filter((item) => !item.readAt);
      return {
        total: unread.length,
        labels: [...new Set(sources.flatMap((source) => source.labels))].map((label) => ({
          label,
          unread: unread.filter((item) => inScope(item, { label })).length,
        })),
        sources: sources.map(({ id }) => ({
          id,
          unread: unread.filter((item) => item.sourceIds.includes(id)).length,
        })),
      };
    }
    if (url.pathname === "/items") {
      if (listsFail) throw new Error("the database is away");
      const order = params.get("order") === "oldest" ? items.toReversed() : items;
      const behind = order.slice(order.findIndex((item) => item.id === params.get("after")) + 1);
      const list = behind.filter(
        (item) =>
          inScope(item, { label: params.get("label"), sourceId: params.get("sourceId") }) &&
          !(params.get("unread") === "true" && item.readAt) &&
          !(params.get("starred") === "true" && !item.starredAt),
      );
      return {
        items: list.slice(0, Number(params.get("limit"))),
        asOf: "2026-12-31T00:00:00.000000Z",
      };
    }
    if (url.pathname === "/search") {
      const results = items.filter((item) => item.title?.includes(params.get("q") ?? ""));
      return { mode: "text-only", reason: "no embedding model is configured", results };
    }
    if (url.pathname === "/items/state") {
      const change = body as ItemsStatePatch;
      const chosen = items.filter((item) =>
        "ids" in change ? change.ids.includes(item.id) : inScope(item, change),
      );
      const changed = chosen.filter((item) => (item.readAt !== null) !== change.read);
      for (const item of changed) item.readAt = change.read ? "2026-12-31T00:00:00.000Z" : null;
      return { changed: changed.map((item) => item.id) };
    }
    const [, id, state] = url.pathname.match(/^\/items\/([0-9a-f]{64})(\/state)?$/) ?? [];
    const item = items.find((candidate) => candidate.id === id);
    if (item && state) {
      const { read, starred } = body as ItemStatePatch;
      // Items of one title are one story.
      const story = items.filter((other) => other !== item && other.title === item.title);
      if (read !== undefined) {
        for (const one of [item, ...story]) one.readAt = read ? "2026-12-31T00:00:00.000Z" : null;
      }
      if (starred !== undefined) item.starredAt = starred ? "2026-12-31T00:00:00.000Z" : null;
      return { state: {}, story: read === undefined ? [] : story.map((other) => other.id) };
    }
    if (item) {
      const { readAt, starredAt, sourceIds, imageUrl, tags } = item;
      return {
        item: { ...item, contentHtml: `<p>Body of ${item.title}</p>` },
        enrichment: { summary: null, summarySource: "feed", translation: null },
        readAt,
        starredAt,
        sourceIds,
        imageUrl,
        tags,
      };
    }
    throw new Error(`no such thing: ${method} ${url.pathname}`);
  }

  return {
    changes,
    items,
    fail: (value: boolean) => {
      failing = value;
    },
    /** Fail whatever asks for a list. */
    failLists: (value: boolean) => {
      listsFail = value;
    },
    /** Answer lists as they are now, but not before the returned function is called. */
    holdLists: hold("lists"),
    holdChanges: hold("changes"),
    fetch: async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), "http://reader.test");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      try {
        // A copy, as over a wire.
        const response = Response.json(structuredClone(answer(init?.method ?? "GET", url, body)));
        if (url.pathname === "/items") await held.lists;
        if (init?.method === "POST") await held.changes;
        return response;
      } catch (error) {
        return Response.json({ error: (error as Error).message }, { status: 500 });
      }
    },
  };
}
