import type {
  ItemStatePatch,
  ItemSummary,
  ItemsStatePatch,
  ItemsTarget,
  Source,
  TagItemsRequest,
  TagPatch,
  TagRef,
} from "@tsuzuri/api";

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

  type Scope = { label?: string | null; sourceId?: string | null; tag?: string | null };
  const inScope = (item: ItemSummary, scope: Scope) =>
    (!scope.tag || item.tags.some((tag) => tag.id === scope.tag)) &&
    item.sourceIds.some((id) => {
      if (scope.sourceId) return id === scope.sourceId;
      return !scope.label || sources.find((s) => s.id === id)?.labels.includes(scope.label);
    });

  const tags = new Map<string, string>();
  /** What an operation on tags found, to put back when it is undone. */
  const before = new Map<string, () => void>();
  /** Do something to the tags as one operation. */
  function operate(work: () => number): { op: string; changed: number } {
    const names = new Map(tags);
    const onItems = items.map((item) => item.tags);
    const op = `op-${before.size + 1}`;
    before.set(op, () => {
      tags.clear();
      for (const [id, name] of names) tags.set(id, name);
      items.forEach((item, index) => {
        item.tags = onItems[index] ?? [];
      });
    });
    return { op, changed: work() };
  }
  const tagOf = (id: string) => ({ id, name: tags.get(id) as string, by: "person" as const });
  const without = (item: ItemSummary, id: string) => item.tags.filter((tag) => tag.id !== id);
  const named = (name: string) =>
    [...tags].find(([, other]) => other.toLowerCase() === name.toLowerCase())?.[0];
  const idOf = (ref: TagRef): string => {
    if ("id" in ref) return ref.id;
    const id = named(ref.name) ?? `tag-${tags.size + 1}`;
    if (!tags.has(id)) tags.set(id, ref.name);
    return id;
  };
  const targeted = (target: ItemsTarget): ItemSummary[] => {
    if ("ids" in target) return items.filter((item) => target.ids.includes(item.id));
    if ("search" in target) {
      return items.filter((item) => item.title?.includes(target.search.q));
    }
    const { show, ...scope } = target.list;
    return items.filter((item) => inScope(item, scope) && !(show === "starred" && !item.starredAt));
  };

  function answerAboutTags(method: string, path: string, body: unknown): unknown {
    if (method === "GET") {
      const listed = [...tags].map(([id, name]) => {
        const on = items.filter((item) => item.tags.some((tag) => tag.id === id));
        const unread = on.filter((item) => !item.readAt).length;
        return { id, name, byModel: false, createdAt: "", items: on.length, unread };
      });
      return { tags: listed };
    }
    if (path === "/items/find") {
      const found = targeted((body as { target: ItemsTarget }).target);
      return { count: found.length, ids: found.map((item) => item.id) };
    }
    if (path === "/tags/of-items") {
      const { ids } = body as { ids: string[] };
      const some = items.filter((item) => ids.includes(item.id));
      return { tags: Object.fromEntries(some.map((item) => [item.id, item.tags])) };
    }
    if (path === "/items/tags") {
      const { target, add = [], remove = [] } = body as TagItemsRequest;
      return operate(() => {
        const some = targeted(target);
        for (const item of some) {
          for (const ref of remove) item.tags = without(item, idOf(ref));
          for (const ref of add) item.tags = [...without(item, idOf(ref)), tagOf(idOf(ref))];
        }
        return some.length;
      });
    }
    const [, id = "", merge] = path.match(/^\/tags\/([^/]+)(\/merge)?$/) ?? [];
    if (method === "PATCH") {
      const { name = "" } = body as TagPatch;
      const other = named(name);
      if (other && other !== id) throw { status: 409, tag: { id: other, name: tags.get(other) } };
      return operate(() => {
        tags.set(id, name);
        for (const item of items) {
          item.tags = item.tags.map((tag) => (tag.id === id ? tagOf(id) : tag));
        }
        return 0;
      });
    }
    return operate(() => {
      const on = items.filter((item) => item.tags.some((tag) => tag.id === id));
      const { into } = (body ?? {}) as { into?: string };
      for (const item of on) {
        item.tags = without(item, id);
        if (merge && into) item.tags = [...without(item, into), tagOf(into)];
      }
      tags.delete(id);
      return on.length;
    });
  }

  function answer(method: string, url: URL, body: unknown): unknown {
    const params = url.searchParams;
    if (method !== "GET" && !/^\/(tags\/of-items|items\/find)$/.test(url.pathname)) {
      changes.push({ path: url.pathname, body });
      if (failing) throw new Error("the disk is full");
    }
    if (url.pathname === "/sources") return { sources };
    const undone = url.pathname.match(/^\/tag-ops\/(.+)\/undo$/)?.[1];
    if (undone) {
      before.get(undone)?.();
      return { op: `${undone}-back`, changed: 1 };
    }
    if (/^\/(tags|items\/(tags|find))(\/|$)/.test(url.pathname)) {
      return answerAboutTags(method, url.pathname, body);
    }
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
          inScope(item, {
            label: params.get("label"),
            sourceId: params.get("sourceId"),
            tag: params.get("tag"),
          }) &&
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
      return {
        mode: "text-only",
        reason: "no embedding model is configured",
        results: results.slice(0, Number(params.get("limit"))),
        asOf: "2026-12-31T00:00:00.000000Z",
      };
    }
    if (url.pathname === "/items/state") {
      const change = body as ItemsStatePatch;
      // Items of one title are one story.
      const stories = new Set(
        "ids" in change && change.scope !== "item"
          ? items.filter((item) => change.ids.includes(item.id)).map((item) => item.title)
          : [],
      );
      const chosen = items.filter((item) =>
        "ids" in change
          ? change.ids.includes(item.id) || stories.has(item.title)
          : inScope(item, change),
      );
      const changed = chosen.filter((item) => (item.readAt !== null) !== change.read);
      for (const item of changed) {
        item.readAt = change.read ? "2026-12-31T00:00:00.000Z" : null;
        item.glanced = "ids" in change && change.glanced === true;
      }
      return { changed: changed.map((item) => item.id) };
    }
    const [, id, state] = url.pathname.match(/^\/items\/([0-9a-f]{64})(\/state)?$/) ?? [];
    const item = items.find((candidate) => candidate.id === id);
    if (item && state) {
      const { read, starred } = body as ItemStatePatch;
      // Items of one title are one story.
      const story = items.filter((other) => other !== item && other.title === item.title);
      if (read !== undefined) {
        for (const one of [item, ...story]) {
          one.readAt = read ? "2026-12-31T00:00:00.000Z" : null;
          one.glanced = false;
        }
      }
      if (starred !== undefined) item.starredAt = starred ? "2026-12-31T00:00:00.000Z" : null;
      return { state: {}, story: read === undefined ? [] : story.map((other) => other.id) };
    }
    if (item) {
      const { readAt, glanced, starredAt, sourceIds, imageUrl, tags } = item;
      return {
        item: { ...item, contentHtml: `<p>Body of ${item.title}</p>` },
        enrichment: { summary: null, summarySource: "feed" },
        readAt,
        glanced,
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
        const { message, status = 500, tag } = error as Error & { status?: number; tag?: unknown };
        return Response.json({ error: tag ? { message: "taken", tag } : message }, { status });
      }
    },
  };
}
