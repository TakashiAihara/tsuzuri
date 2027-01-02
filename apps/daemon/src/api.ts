import { type ItemsTarget, MAX_TAGGED_AT_ONCE } from "@tsuzuri/api";
import {
  checkFetchTarget,
  checkLiteralTarget,
  checkSourceConfig,
  RuleError,
  registry,
  toCollectorSubscription,
} from "@tsuzuri/collector";
import {
  leadImage,
  MAX_SEARCH_TERMS,
  normalizeLabel,
  type OpmlOutline,
  searchTerms,
  tagKey,
} from "@tsuzuri/core";
import {
  clusterMemberIds,
  type Database,
  DEFAULT_USER_ID,
  hybridSearch,
  type ItemDetails,
  itemDetails,
  itemIdsWithTerms,
  itemState,
  items,
  listedItemIds,
  listTags,
  listTimeline,
  readTags,
  rejectSuggestion,
  sources,
  suggestionExists,
  type TagOnItem,
  tagExists,
  tagsOfItems,
  unreadCounts,
  unreadItemIds,
  visibleUntil,
  withStoryMembers,
} from "@tsuzuri/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import type postgres from "postgres";
import { z } from "zod";

import type { Config } from "./config.ts";
import type { ClusteringService } from "./enrich/clustering.ts";
import type { EmbeddingService } from "./enrich/embeddings.ts";
import { EnrichmentPreconditionError, type EnrichmentService } from "./enrich/enrichment.ts";
import { InterestPreconditionError, type InterestService } from "./enrich/interest.ts";
import type { CollectorHandle, createIngestion } from "./ingestion.ts";
import type { ItemStates } from "./item-state.ts";
import { NotReadyError } from "./journal.ts";
import type { LoadRunner } from "./load/runner.ts";
import { parseOpml, renderOpml } from "./opml.ts";
import { refuseCrossSiteWrites } from "./same-site.ts";
import { parseSince } from "./search-params.ts";
import { SpoolError } from "./spool.ts";
import {
  SubscriptionChangeError,
  SubscriptionStorageError,
  type Subscriptions,
} from "./subscriptions.ts";
import { NoSuchTagError, TagNameTakenError, type TagService } from "./tagging.ts";

/**
 * The daemon's JSON API.
 *
 * The CLI, the web UI and the MCP server are all clients of this and nothing
 * else. Keeping them off the database directly is what stops one of them
 * growing behaviour the others do not have.
 */

export type ApiDeps = {
  db: Database;
  /** Raw driver handle. Search is written in SQL that Drizzle cannot express. */
  sql: postgres.Sql;

  config: Config;
  embeddings: EmbeddingService;
  interest: InterestService;
  clustering: ClusteringService;
  enrichment: EnrichmentService;
  subscriptions: Subscriptions;
  itemStates: ItemStates;
  tagging: TagService;
  collector: CollectorHandle;
  loads: LoadRunner;
  preview: ReturnType<typeof createIngestion>["preview"];
};

/** Text PostgreSQL can hold: without U+0000 and without half a character. */
const isStorable = (value: string) => value.isWellFormed() && !value.includes("\u0000");
const storableText = z.string().refine(isStorable, "not storable as text");
const labelSchema = storableText.refine((name) => normalizeLabel(name) !== null, "a blank label");

/** Longer is no name, and would not fit beside others anywhere. */
const MAX_TAG_NAME = 100;
const tagNameSchema = storableText
  .refine((name) => tagKey(name) !== null, "a blank tag")
  .refine((name) => name.length <= MAX_TAG_NAME, "too long");

/** The largest value of the integer column it goes into. */
const MAX_FETCH_INTERVAL_SECONDS = 2_147_483_647;

/** Its bytes have to fit an entry of the unique index they are in. */
const MAX_URL_BYTES = 2048;
const urlSchema = z
  .url()
  .and(storableText)
  .refine((url) => Buffer.byteLength(url) <= MAX_URL_BYTES, "too long");

/** Deeper than any rule. Without an end, a body of brackets overflows the stack. */
const MAX_DEPTH = 20;
const storableJson = (value: unknown, depth = 0): boolean => {
  if (typeof value === "string") return isStorable(value);
  if (typeof value !== "object" || value === null) return true;
  if (depth >= MAX_DEPTH) return false;
  return Object.entries(value).every(
    ([key, child]) => isStorable(key) && storableJson(child, depth + 1),
  );
};
/**
 * A subscription's rule. Here only that it can be stored; what it may say is
 * for the implementation of its kind, which `subscriptions` asks.
 */
const configSchema = z
  .record(z.string(), z.unknown())
  .refine((config) => storableJson(config), "not storable as text, or nested too deep");

const kindSchema = z.enum(["feed", "external", "rule", "plugin"]).default("feed");

const addSourceSchema = z.object({
  url: urlSchema,
  title: storableText.optional(),
  kind: kindSchema,
  config: configSchema.default({}),
  fetchIntervalSeconds: z.number().int().min(60).max(MAX_FETCH_INTERVAL_SECONDS).optional(),
  labels: z.array(labelSchema).default([]),
});

/** The same for what comes out of an OPML file. */
const outlineSchema = z.object({
  xmlUrl: urlSchema,
  title: storableText.nullable(),
  htmlUrl: storableText.nullable(),
  labels: z.array(labelSchema),
});

const previewSourceSchema = z.strictObject({
  url: urlSchema,
  kind: kindSchema,
  config: configSchema.default({}),
});

const patchSourceSchema = z
  .strictObject({
    disabled: z.boolean().optional(),
    config: configSchema.optional(),
    labels: z
      .strictObject({
        add: z.array(labelSchema).optional(),
        remove: z.array(labelSchema).optional(),
      })
      .optional(),
  })
  // Strict, and not empty: a misspelt field would otherwise answer 200 and
  // change nothing.
  .refine(
    ({ disabled, config, labels }) =>
      disabled !== undefined ||
      config !== undefined ||
      Boolean(labels?.add?.length || labels?.remove?.length),
    "nothing to change",
  );

/**
 * Shortest abbreviation accepted for an item id.
 *
 * Eight is what the CLI prints, so anything it shows can be pasted back. Below
 * that, collisions stop being theoretical.
 */
const MIN_ID_PREFIX = 8;

/** One subscription, the ones under one label, or what carries one tag. None is everything. */
const scopeFields = {
  sourceId: z.uuid().optional(),
  label: labelSchema.optional(),
  /** By id, because its name may change while a list of it is open. */
  tag: z.uuid().optional(),
};
type ScopeFields = {
  sourceId?: string | undefined;
  label?: string | undefined;
  tag?: string | undefined;
};
const oneScope = ({ sourceId, label, tag }: ScopeFields) =>
  [sourceId, label, tag].filter((field) => field !== undefined).length <= 1;
const ONE_SCOPE = "sourceId, label and tag cannot be combined";

const listItemsSchema = z
  .object({
    /** Leave out what is read. On unless `starred` or a tag is asked for. */
    unread: z.stringbool().optional(),
    starred: z.stringbool().default(false),
    limit: z.coerce.number().int().min(1).max(500).default(50),
    ...scopeFields,
    /**
     * Ordering. Omitted means whatever TIMELINE_DEFAULT_SORT says, which is
     * `recent` unless someone changed it.
     */
    sort: z.enum(["recent", "score"]).optional(),
    /** Direction of the date order. Naming one asks for that order. */
    order: z.enum(["newest", "oldest"]).optional(),
    /**
     * Continue behind the item with this id, in date order. A ranked list is one
     * page: its scores change with the clock, so there is no "behind".
     */
    after: z.string().optional(),
    /**
     * One row per story rather than one per report of it. On by default: a
     * story syndicated to eight outlets occupying eight rows is the thing
     * clustering exists to stop. Has no effect while clustering is off, since
     * then nothing belongs to a cluster.
     */
    collapse: z.stringbool().default(true),
  })
  .refine(oneScope, ONE_SCOPE)
  .refine(({ sort, order, after }) => sort !== "score" || !(order || after), {
    error: "a ranked list has no order and no after",
  })
  .refine(({ sort, starred, tag }) => sort !== "score" || !(starred || tag), {
    error: "starred and tagged items are listed by date",
  });

/** Within what PostgreSQL can hold: the year 0 is a date in ISO 8601 and none there. */
const instantSchema = z.iso
  .datetime()
  .refine((value) => new Date(value).getTime() >= 0, "before 1970");

const itemsStateSchema = z.union([
  z.strictObject({
    read: z.boolean(),
    ids: z.array(z.string().regex(/^[0-9a-f]{64}$/, "not a full item id")),
    scope: z.enum(["item", "cluster"]).default("cluster"),
  }),
  z
    .strictObject({
      read: z.literal(true),
      until: instantSchema,
      ...scopeFields,
      olderThan: z.string().optional(),
      newerThan: z.string().optional(),
    })
    .refine(oneScope, ONE_SCOPE),
]);

const itemIdsSchema = z.array(z.string().regex(/^[0-9a-f]{64}$/, "not a full item id"));
const targetSchema: z.ZodType<ItemsTarget> = z.union([
  z.strictObject({ ids: itemIdsSchema.max(MAX_TAGGED_AT_ONCE) }),
  z.strictObject({
    list: z
      .strictObject({
        show: z.enum(["unread", "all", "starred"]),
        ...scopeFields,
        collapse: z.boolean().default(true),
      })
      .refine(oneScope, ONE_SCOPE),
    until: instantSchema,
  }),
  z.strictObject({
    search: z
      .strictObject({
        // A search takes the first words of a long question. Every article that
        // holds only those is not what was asked for.
        q: storableText
          .trim()
          .min(1)
          .refine((q) => q.split(/\s+/).length <= MAX_SEARCH_TERMS, "too many words"),
        ...scopeFields,
      })
      .refine(oneScope, ONE_SCOPE),
    until: instantSchema,
  }),
]);

const tagRefSchema = z.union([
  z.strictObject({ id: z.uuid() }),
  z.strictObject({ name: tagNameSchema }),
]);
const tagItemsSchema = z
  .strictObject({
    target: targetSchema,
    add: z.array(tagRefSchema).max(100).default([]),
    remove: z.array(tagRefSchema).max(100).default([]),
  })
  .refine(({ add, remove }) => add.length + remove.length > 0, "nothing to change");

/**
 * PostgreSQL's own text form of an instant, as raw queries on this connection
 * return it, in the form every other endpoint answers with.
 */
function isoInstant(value: string): string {
  return new Date(value).toISOString();
}

function listedFields(details: ItemDetails | undefined, tags: TagOnItem[] | undefined) {
  return {
    readAt: details?.readAt ? isoInstant(details.readAt) : null,
    starredAt: details?.starredAt ? isoInstant(details.starredAt) : null,
    sourceIds: details?.sourceIds ?? [],
    imageUrl: details?.imageUrl ?? leadImage(details?.imageTags ?? []),
    tags: tags ?? [],
  };
}

const NOT_FETCHING = "this daemon does not fetch (COLLECTOR_ENABLED=false)";

export function createApi(deps: ApiDeps) {
  // Aliased: `sql` in this file is Drizzle's template tag, imported above.
  const { db, sql: rawSql, config, embeddings, interest, clustering, enrichment } = deps;
  const { subscriptions, itemStates, tagging, collector, loads, preview } = deps;
  const app = new Hono();

  app.use(refuseCrossSiteWrites);

  // Clients parse every answer as JSON, errors included.
  app.onError((error, c) => {
    // The two that are about the request and not about the daemon.
    if (error instanceof NoSuchTagError) return c.json({ error: error.message }, 404);
    if (error instanceof TagNameTakenError) {
      return c.json({ error: { message: error.message, tag: error.by } }, 409);
    }
    if (error instanceof SubscriptionChangeError) return c.json({ error: error.message }, 400);
    console.error(`${c.req.method} ${c.req.path} failed:`, error);
    // The change could not be recorded, which says nothing about the request.
    const unavailable =
      error instanceof SubscriptionStorageError ||
      error instanceof NotReadyError ||
      error instanceof SpoolError;
    const status = unavailable ? 503 : 500;
    return c.json({ error: error.message }, status);
  });

  app.get("/health", (c) => c.json({ ok: true }));

  app.get("/sources", async (c) => {
    const rows = await db.select().from(sources).orderBy(asc(sources.createdAt), asc(sources.id));
    return c.json({ sources: rows });
  });

  /**
   * Answers a change with the row it wrote. Another request may have removed
   * the subscription since, and then there is nothing to show.
   */
  async function answerWithSource(c: Context, id: string, status: 200 | 201) {
    const [source] = await db.select().from(sources).where(eq(sources.id, id));
    return source ? c.json({ source }, status) : c.json({ error: "not found" }, 404);
  }

  app.post("/sources", async (c) => {
    const parsed = addSourceSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: z.treeifyError(parsed.error) }, 400);

    // Subscribing is an instruction to fetch, and this endpoint is reachable
    // by an agent whose inputs include untrusted article text.
    const allowed = await checkFetchTarget(parsed.data.url, {
      allowPrivate: config.FETCH_ALLOW_PRIVATE_TARGETS,
    });
    if (!allowed.ok) return c.json({ error: `refusing to subscribe: ${allowed.reason}` }, 400);

    const { url, kind, config: rule, title, labels, fetchIntervalSeconds } = parsed.data;
    const subscription = await subscriptions.subscribe({
      url,
      kind,
      config: rule,
      title: title ?? null,
      siteUrl: null,
      fetchIntervalSeconds: fetchIntervalSeconds ?? config.DEFAULT_FETCH_INTERVAL_SECONDS,
      labels,
    });
    if (!subscription) return c.json({ error: "already subscribed" }, 409);
    return answerWithSource(c, subscription.id, 201);
  });

  /**
   * Fetch a page or a feed once and answer with the articles a rule makes of
   * it. Nothing is subscribed to and nothing stored.
   *
   * What the site or the rule got wrong is 422: the request was fine, and the
   * message is the one the subscription would show as its last error.
   */
  app.post("/sources/preview", async (c) => {
    const parsed = previewSourceSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: z.treeifyError(parsed.error) }, 400);
    if (!config.COLLECTOR_ENABLED) return c.json({ error: NOT_FETCHING }, 409);

    const { url, kind } = parsed.data;
    const allowed = await checkFetchTarget(url, {
      allowPrivate: config.FETCH_ALLOW_PRIVATE_TARGETS,
    });
    if (!allowed.ok) return c.json({ error: `refusing to fetch: ${allowed.reason}` }, 400);

    let rule: Record<string, unknown>;
    try {
      rule = checkSourceConfig(kind, parsed.data.config);
    } catch (error) {
      if (error instanceof RuleError) return c.json({ error: error.message }, 400);
      throw error;
    }
    const result = await preview({ url, kind, config: rule });
    if ("error" in result) return c.json({ error: result.error }, 422);
    return c.json({
      items: result.items.map((item) => ({
        url: item.url,
        title: item.title,
        author: item.author,
        publishedAt: item.publishedAt,
        publishedAtEstimated: item.publishedAtEstimated,
        summary: item.summary,
        imageUrl: item.imageUrl,
        contentHtml: item.contentHtml,
      })),
    });
  });

  /** Stop or restart fetching a subscription, or change its labels or its rule. */
  app.patch("/sources/:id", async (c) => {
    const parsed = patchSourceSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!parsed.success) return c.json({ error: z.treeifyError(parsed.error) }, 400);
    const sourceId = c.req.param("id").toLowerCase();
    if (!(await subscriptions.update(sourceId, parsed.data))) {
      return c.json({ error: "not found" }, 404);
    }
    return answerWithSource(c, sourceId, 200);
  });

  app.delete("/sources/:id", async (c) => {
    if (!(await subscriptions.unsubscribe(c.req.param("id").toLowerCase()))) {
      return c.json({ error: "not found" }, 404);
    }
    return c.json({ deleted: 1 });
  });

  app.post("/sources/import-opml", async (c) => {
    const xml = await c.req.text();
    let outlines: OpmlOutline[];
    try {
      outlines = parseOpml(xml);
    } catch (error) {
      return c.json({ error: `not readable as OPML: ${(error as Error).message}` }, 400);
    }
    // Left out rather than failing the file: the rest of it is still good, and
    // recorded, such an address would fail on every fetch from then on. Names
    // are not looked up, unlike in POST /sources: a resolver that is down for a
    // minute must not drop feeds from the list, and every fetch checks again.
    const usable: OpmlOutline[] = [];
    const rejected: OpmlOutline[] = [];
    for (const outline of outlines) {
      const allowed =
        outlineSchema.safeParse(outline).success &&
        checkLiteralTarget(outline.xmlUrl, { allowPrivate: config.FETCH_ALLOW_PRIVATE_TARGETS }).ok;
      (allowed ? usable : rejected).push(outline);
    }
    const result = await subscriptions.importFeeds(
      usable.map((outline) => ({
        kind: "feed" as const,
        config: {},
        url: outline.xmlUrl,
        title: outline.title,
        siteUrl: outline.htmlUrl,
        fetchIntervalSeconds: config.DEFAULT_FETCH_INTERVAL_SECONDS,
        labels: outline.labels,
      })),
    );
    return c.json({
      imported: result.imported.length,
      skipped: result.skipped,
      relabelled: result.relabelled,
      rejected: rejected.map((outline) => outline.xmlUrl),
      sources: result.imported.map(({ id, url }) => ({ id, url })),
    });
  });

  app.get("/sources/export-opml", async (c) =>
    c.body(renderOpml(await subscriptions.list()), 200, {
      "content-type": "text/x-opml; charset=utf-8",
    }),
  );

  /**
   * Poll subscriptions now.
   *
   * `all=true` ignores the collector's schedule, which is what a human wants
   * right after importing an OPML file or adding a feed. Which subscriptions
   * are due is the collector's call, from its own state in storage.
   */
  app.post("/ingest/run", async (c) => {
    if (!config.COLLECTOR_ENABLED) {
      return c.json({ error: `${NOT_FETCHING}: run tsuzuri collect` }, 409);
    }
    const all = c.req.query("all") === "true";

    // The whole list goes in: which subscriptions are due is the collector's
    // call, so cutting it short here could leave a due one out.
    const list = (await subscriptions.list()).map(toCollectorSubscription);
    // Loads queued before this request (startup catch-up, an earlier flush,
    // a rebuild) are not its own, so the count starts once they finish. The
    // tick starts first, so fetching does not wait behind them.
    const earlier = loads.settled();
    const ticking = collector.tick(list, { force: all });
    // A tick that rejects while this waits must not be an unhandled
    // rejection; `await ticking` below still throws it.
    ticking.catch(() => undefined);
    await earlier;
    const before = loads.totals();
    const { subscriptions: outcomes, busy } = await ticking;
    if (busy) return c.json({ error: "a fetch is already running" }, 409);

    // A flush with something to write (this one, or the one the tick ran
    // when its interval came round) queues a load through onFlush. When no
    // load applied (none ran, or the hook's threw and was only logged), one
    // more load here picks up what is pending. Left to the next load (and
    // then missing from this answer's count): a sync that failed after an
    // applied load, and a hook load that threw after another one applied.
    // The items this request inserted are the runner's growth since the
    // count started, which also takes in a load another request started
    // inside that window.
    await collector.flush();
    await loads.settled();
    if (loads.totals().runs === before.runs) await loads.load();
    return c.json({
      polled: outcomes.length,
      inserted: loads.totals().inserted - before.inserted,
      stoppedAt: loads.last()?.stoppedAt ?? null,
      failed: outcomes.filter((o) => o.status === "failed").length,
      outcomes,
    });
  });

  /**
   * Re-apply everything in storage to PostgreSQL: the subscription list and
   * what was read, starred and skipped from their events, then every object of
   * items.
   *
   * Items are not deleted first: embeddings, enrichments and tag decisions are
   * not in storage yet, so removing items would cascade them away.
   */
  app.post("/rebuild", async (c) => c.json(await loads.rebuild()));

  app.get("/items", async (c) => {
    const parsed = listItemsSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: z.treeifyError(parsed.error) }, 400);
    const { starred, limit, tag, order } = parsed.data;
    // A starred or tagged list is what a person kept, read or not.
    const unread = parsed.data.unread ?? !(starred || tag);
    const collapse = collapses({ ...parsed.data, starred });
    let after: string | null = null;
    if (parsed.data.after !== undefined) {
      const resolved = await resolveItemId(parsed.data.after);
      if ("error" in resolved) return c.json({ error: `after: ${resolved.error}` }, 400);
      after = resolved.id;
    }

    const sort =
      parsed.data.sort ??
      (order || after || starred || tag ? "recent" : config.TIMELINE_DEFAULT_SORT);

    const sourceIds = await scopeOf(parsed.data);
    // Before the list is read, so that nothing it lacks counts as shown.
    const asOf = await visibleUntil(rawSql);

    const listRecent = () =>
      listTimeline(rawSql, {
        userId: DEFAULT_USER_ID,
        limit,
        sourceIds,
        tagId: tag ?? null,
        unreadOnly: unread,
        starredOnly: starred,
        collapse,
        order: order ?? "newest",
        after,
      });

    /**
     * Ranked ordering, when it was asked for and can actually run.
     *
     * Asking for a ranked list while scoring is off is not an error. An install
     * with no embedding model, or with scoring switched off, is a supported
     * configuration rather than a broken one, so the request degrades to date
     * order and the response says which of the several possible reasons applied
     * -- exactly as /search reports why its vector arm did not run.
     */
    if (sort === "score") {
      const page = await interest.rank({ limit, unreadOnly: unread, sourceIds, collapse });
      const rows = page.scoring.active
        ? page.items
        : (await listRecent()).map((item) => ({
            ...item,
            interest: 0,
            affinitySimilarity: 0,
            exploration: false,
          }));
      return c.json({ items: await asListed(rows), scoring: page.scoring, asOf });
    }

    return c.json({ items: await asListed(await listRecent()), asOf });
  });

  app.get("/unread", async (c) => c.json(await unreadCounts(rawSql, DEFAULT_USER_ID)));

  /**
   * Carry the model's summary where there is one, and say which it is.
   *
   * A listing returns whatever the feed supplied, which is not what enrichment
   * is for. The current summary replaces it when one exists, and
   * `summarySource` says which of the two the reader is looking at -- without
   * it "is enrichment doing anything" cannot be answered from a response, which
   * is the failure `mode` and `reason` exist to prevent on a search (D35).
   *
   * "feed" therefore covers an item with no summary at all: the feed is the
   * only source that could have supplied one, and no summary is not a summary
   * from the model.
   */
  async function withModelSummaries<T extends { id: string; summary: string | null }>(rows: T[]) {
    const summaries = await enrichment.currentSummaries(rows.map((row) => row.id));
    return rows.map((row) => {
      const fromModel = summaries.get(row.id);
      return {
        ...row,
        summary: fromModel ?? row.summary,
        summarySource: fromModel === undefined ? ("feed" as const) : ("model" as const),
      };
    });
  }

  /** What every listed item says about itself, whichever query chose it. */
  async function asListed<T extends { id: string; summary: string | null; publishedAt: string }>(
    rows: T[],
  ) {
    const ids = rows.map((row) => row.id);
    const [details, tags, summarised] = await Promise.all([
      itemDetails(rawSql, { userId: DEFAULT_USER_ID, ids }),
      tagsOfItems(rawSql, DEFAULT_USER_ID, ids),
      withModelSummaries(rows),
    ]);
    return summarised.map((row) => ({
      ...row,
      publishedAt: isoInstant(row.publishedAt),
      ...listedFields(details.get(row.id), tags.get(row.id)),
    }));
  }

  /**
   * Whether a list shows a story as one row.
   *
   * Within one subscription there is nothing to collapse: a story never holds
   * two items from the same feed. And a star or a tag is on one report, which
   * the representative of its story would hide.
   */
  function collapses(list: ScopeFields & { starred: boolean; collapse: boolean }): boolean {
    return list.collapse && !list.sourceId && !list.tag && !list.starred;
  }

  /**
   * The subscriptions a request is restricted to, null when it is not.
   *
   * Every query takes subscriptions and none knows about labels, so what a
   * label means is said once. A label nobody uses is an empty list, not an
   * error: it stops existing with the last subscription that carries it.
   */
  async function scopeOf(scope: ScopeFields): Promise<string[] | null> {
    // Its articles may all be under another tag by now, and a list that was left
    // open would go on changing them.
    if (scope.tag && !(await tagExists(rawSql, DEFAULT_USER_ID, scope.tag))) {
      throw new NoSuchTagError(`no tag with id ${scope.tag}`);
    }
    if (scope.sourceId) return [scope.sourceId];
    if (scope.label === undefined) return null;
    const rows = await db
      .select({ id: sources.id })
      .from(sources)
      .where(sql`${normalizeLabel(scope.label)} = ANY(${sources.labels})`);
    return rows.map((row) => row.id);
  }

  /**
   * Resolve an item id that may have been abbreviated.
   *
   * Item ids are 64 hex characters, which nothing displays in full: the CLI
   * prints the first eight, and an agent pays for every one it repeats. Without
   * this, `tsuzuri read` and `tsuzuri show` did not compose at all -- the id you
   * were shown was not an id the next command accepted.
   *
   * Ambiguity is an error rather than a guess. Two articles sharing a prefix is
   * vanishingly unlikely at this length, but resolving to whichever one sorted
   * first would silently show the wrong article, and marking it read would
   * silently hide the wrong one.
   */
  async function resolveItemId(
    idOrPrefix: string,
  ): Promise<{ id: string } | { error: string; status: 404 | 400 }> {
    const candidate = idOrPrefix.trim().toLowerCase();
    if (!/^[0-9a-f]+$/.test(candidate)) return { error: "not found", status: 404 };
    if (candidate.length < MIN_ID_PREFIX) {
      return { error: `id prefix must be at least ${MIN_ID_PREFIX} characters`, status: 400 };
    }

    // A full-length id is checked for existence too, rather than trusted. It
    // reads fine on GET, which looks the row up anyway, but a state update
    // would take it straight to an insert and turn a missing article into a
    // foreign key violation -- a 500 where the answer is 404.
    const matches = await db
      .select({ id: items.id })
      .from(items)
      .where(
        candidate.length === 64
          ? eq(items.id, candidate)
          : sql`${items.id} LIKE ${`${candidate}%`}`,
      )
      .limit(2);

    if (matches.length === 0) return { error: "not found", status: 404 };
    if (matches.length > 1) {
      return { error: `id prefix "${candidate}" matches more than one item`, status: 400 };
    }
    return { id: (matches[0] as { id: string }).id };
  }

  app.get("/items/:id", async (c) => {
    const resolved = await resolveItemId(c.req.param("id"));
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);

    const [row] = await db.select().from(items).where(eq(items.id, resolved.id));
    if (!row) return c.json({ error: "not found" }, 404);
    const details = await itemDetails(rawSql, { userId: DEFAULT_USER_ID, ids: [resolved.id] });
    const tags = await tagsOfItems(rawSql, DEFAULT_USER_ID, [resolved.id]);
    // What a model said about it, beside the article. Writing a translation
    // nobody can read is not enrichment, it is cost.
    return c.json({
      item: row,
      enrichment: await enrichment.currentFor(resolved.id),
      ...listedFields(details.get(resolved.id), tags.get(resolved.id)),
    });
  });

  /**
   * Mark many items at once: these, or the unread ones of a list.
   *
   * Answers with the items it changed. Sent back as `ids` with the opposite
   * `read` and `scope: "item"`, they undo it, which matters for a change that
   * one key press makes to a thousand articles.
   */
  app.post("/items/state", async (c) => {
    const body = itemsStateSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: z.treeifyError(body.error) }, 400);

    if ("ids" in body.data) {
      const { ids, read, scope } = body.data;
      const known =
        scope === "cluster" ? await withStoryMembers(rawSql, ids) : await existingItems(ids);
      return c.json({ changed: await itemStates.markRead(known, read) });
    }

    const { until, sourceId, tag } = body.data;
    const bounds = { olderThan: null as string | null, newerThan: null as string | null };
    for (const side of ["olderThan", "newerThan"] as const) {
      const id = body.data[side];
      if (id === undefined) continue;
      const resolved = await resolveItemId(id);
      if ("error" in resolved) return c.json({ error: `${side}: ${resolved.error}` }, 400);
      bounds[side] = resolved.id;
    }
    const unread = await unreadItemIds(rawSql, {
      userId: DEFAULT_USER_ID,
      sourceIds: await scopeOf(body.data),
      tagId: tag ?? null,
      storedUntil: until,
      // As GET /items shows it.
      collapse: collapses({ sourceId, tag, starred: false, collapse: true }),
      ...bounds,
    });
    return c.json({ changed: await itemStates.markRead(unread, true) });
  });

  /** Of these ids, the ones there is an item for. */
  async function existingItems(ids: string[]): Promise<string[]> {
    const rows = await db.select({ id: items.id }).from(items).where(inArray(items.id, ids));
    return rows.map((row) => row.id);
  }

  /** Mark read / unread / starred / skipped. All of these feed interest scoring. */
  app.post("/items/:id/state", async (c) => {
    const body = z
      .object({
        read: z.boolean().optional(),
        starred: z.boolean().optional(),
        skipped: z.boolean().optional(),
        /**
         * `cluster` (the default) carries a read to every report of the same
         * story (D24), so a story read through search or MCP does not stay
         * unread in the collapsed list. `item` is for a client showing every
         * report. Only the read is carried: a star or a skip is about the
         * article in front of you. Carried reads do not inflate the interest
         * profile, which folds a cluster into one signal.
         */
        scope: z.enum(["item", "cluster"]).default("cluster"),
      })
      // There would be nothing to record, and so no state to answer with.
      .refine(
        ({ read, starred, skipped }) => [read, starred, skipped].some((mark) => mark !== undefined),
        "nothing to change",
      )
      .safeParse(await c.req.json());
    if (!body.success) return c.json({ error: z.treeifyError(body.error) }, 400);

    const resolved = await resolveItemId(c.req.param("id"));
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);

    const { scope, ...change } = body.data;
    const others =
      scope === "cluster" && change.read !== undefined
        ? (await clusterMemberIds(rawSql, resolved.id)).filter((id) => id !== resolved.id)
        : [];
    await itemStates.mark(resolved.id, change, others);

    const [state] = await db
      .select()
      .from(itemState)
      .where(and(eq(itemState.userId, DEFAULT_USER_ID), eq(itemState.itemId, resolved.id)));
    return c.json({ state, story: others });
  });

  const searchSchema = z
    .object({
      q: z.string().trim().min(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      since: z.string().optional(),
      ...scopeFields,
      unreadOnly: z.stringbool().default(false),
    })
    .refine(oneScope, ONE_SCOPE);

  /**
   * Hybrid search.
   *
   * Answers with a `mode` because degrading is normal here rather than
   * exceptional: an install with no embedding model is a supported
   * configuration, not a broken one. A caller cannot tell "nothing matched"
   * from "half the search was switched off" by looking at an empty list, so the
   * response says which, and why.
   */
  app.get("/search", async (c) => {
    const parsed = searchSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: z.treeifyError(parsed.error) }, 400);

    let since: Date | null;
    try {
      since = parseSince(parsed.data.since);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }

    // Before the search, as for a listing.
    const asOf = await visibleUntil(rawSql);
    const embedded = await embeddings.embedQuery(parsed.data.q);

    const result = await hybridSearch(rawSql, {
      terms: searchTerms(parsed.data.q),
      queryVector: embedded.status === "ok" ? embedded.vector : null,
      limit: parsed.data.limit,
      since,
      sourceIds: await scopeOf(parsed.data),
      tagId: parsed.data.tag ?? null,
      unreadOnly: parsed.data.unreadOnly,
      userId: DEFAULT_USER_ID,
      maxDistance: config.SEARCH_MAX_DISTANCE,
    });

    return c.json({
      mode: result.mode,
      ...(embedded.status === "unavailable" ? { reason: embedded.reason } : {}),
      results: await asListed(result.hits),
      asOf,
    });
  });

  app.get("/embeddings/status", async (c) => c.json(await embeddings.status()));

  app.get("/interest/status", async (c) => c.json(await interest.status()));

  /**
   * Rebuild the interest profile now.
   *
   * Awaited rather than detached, unlike the embedding reindex: a rebuild reads
   * a bounded set of signalled items and runs k-means over them in memory, so it
   * finishes in the time a request can wait. Nothing about it outlives the call.
   */
  app.post("/interest/rebuild", async (c) => {
    try {
      return c.json(await interest.rebuild());
    } catch (error) {
      // Only a precondition is the caller's fault. A database failure answered
      // as 400 tells a client its request was malformed when retrying would
      // have worked.
      if (error instanceof InterestPreconditionError) {
        return c.json({ error: error.message }, 400);
      }
      console.error("interest rebuild failed:", error);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  /**
   * Re-embed everything into the configured model.
   *
   * Answers immediately rather than holding the request open: a full rebuild
   * runs for as long as the corpus takes, which is minutes on a real install.
   * Progress is read from /embeddings/status, which is also where an
   * interrupted rebuild is visible.
   */
  app.post("/embeddings/reindex", async (c) => {
    const parsed = z
      .object({ model: z.string().min(1) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: z.treeifyError(parsed.error) }, 400);

    try {
      // Deliberately not awaited. Errors surface through the status endpoint.
      const running = embeddings.reindex({ model: parsed.data.model });
      // Give it long enough to fail on its preconditions, so an obviously wrong
      // call answers with the reason instead of a cheerful 202.
      const outcome = await Promise.race([
        running.then(() => "done" as const),
        Bun.sleep(250).then(() => "running" as const),
      ]);
      if (outcome === "running")
        void running.catch((error) => console.error("reindex failed:", error));
      return c.json({ status: outcome, ...(await embeddings.status()) }, 202);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  /**
   * Re-run enrichment over history.
   *
   * `since` is required rather than defaulted: an unbounded rerun would spend
   * the whole corpus in one request, and every caller who wants one knows what
   * period they mean. Awaited, like the profile rebuild, because it runs in
   * bounded time and its result is the answer.
   */
  app.post("/enrich", async (c) => {
    const parsed = z
      .object({
        /**
         * Trimmed before the length check, so a request that sends only
         * whitespace is a 400 here rather than an absent period reaching
         * parseSince as a null the caller then has to re-check.
         */
        since: z.string().trim().min(1),
        kind: z.enum(["summary", "translation", "tags"]).optional(),
        /**
         * Re-run items the store already holds something for, ignoring any
         * retry backoff.
         *
         * A JSON boolean because that is what the CLI sends; z.stringbool()
         * would accept `force=true` from a query string and reject the boolean
         * every other client sends.
         */
        force: z.boolean().default(false),
        /**
         * The instant a forced rerun measures against, as an ISO 8601 instant
         * or a duration such as 1h.
         *
         * The value the last response returned, which is what makes a rerun
         * continue past the articles the previous one wrote rather than
         * re-picking them. Accepted as a string rather than as a Date so the
         * error for an unreadable one is the same 400 an unreadable `since`
         * gets.
         */
        forceBefore: z.string().trim().min(1).optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: z.treeifyError(parsed.error) }, 400);

    let since: Date;
    let forceBefore: Date | null;
    try {
      // Trimmed and non-empty above, so parseSince answers with a Date or
      // throws; it returns null only for an absent value.
      since = parseSince(parsed.data.since) as Date;
      forceBefore = parseSince(parsed.data.forceBefore) as Date | null;
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    // A cutoff in the future counts nothing as answered, so every call would
    // re-pick the same articles and never get past them.
    if (forceBefore && forceBefore.getTime() > Date.now()) {
      return c.json({ error: "forceBefore is in the future" }, 400);
    }

    try {
      // 200 with the counts even when the run was cut short: a configuration
      // error after some items were written is not a request that failed, and
      // answering 500 would tell the caller nothing was enriched.
      return c.json(
        await enrichment.runOver({
          since,
          kind: parsed.data.kind ?? null,
          force: parsed.data.force,
          forceBefore,
        }),
      );
    } catch (error) {
      // As with the profile rebuild: only a precondition is the caller's fault,
      // and a database failure answered as 400 would tell a client its request
      // was malformed when retrying would have worked.
      if (error instanceof EnrichmentPreconditionError) {
        return c.json({ error: error.message }, 400);
      }
      console.error("enrichment rerun failed:", error);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  /**
   * Delete enrichments that are not the current ones.
   *
   * No parameter saying which to keep, and that is the whole point: a prune
   * that could be asked to keep nothing would delete every answer this
   * installation has, including the comparison between prompt versions that
   * the key exists to make possible (D27). The CLI still makes the person type
   * `--keep-current`, because naming the intent is worth something even when
   * the API cannot express the alternative.
   */
  app.post("/enrich/prune", async (c) => {
    try {
      return c.json({ pruned: await enrichment.prune() });
    } catch (error) {
      if (error instanceof EnrichmentPreconditionError) {
        return c.json({ error: error.message }, 400);
      }
      console.error("enrichment prune failed:", error);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  /** Translate one body, on request. See D30 for why this is not automatic. */
  app.post("/items/:id/translate", async (c) => {
    const resolved = await resolveItemId(c.req.param("id"));
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);

    try {
      return c.json(await enrichment.translateBody(resolved.id));
    } catch (error) {
      if (error instanceof EnrichmentPreconditionError) {
        return c.json({ error: error.message }, 400);
      }
      console.error("translation failed:", error);
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  /** The items a target stands for, of those there are. */
  async function targetOf(target: ItemsTarget): Promise<string[]> {
    if ("ids" in target) return target.ids.length === 0 ? [] : existingItems(target.ids);
    const scope = "list" in target ? target.list : target.search;
    const within = {
      userId: DEFAULT_USER_ID,
      sourceIds: await scopeOf(scope),
      tagId: scope.tag ?? null,
      until: target.until,
    };
    if ("search" in target) {
      return itemIdsWithTerms(rawSql, { ...within, terms: searchTerms(target.search.q) });
    }
    const { show, collapse = true, ...list } = target.list;
    return listedItemIds(rawSql, {
      ...within,
      show,
      collapse: collapses({ ...list, collapse, starred: show === "starred" }),
    });
  }

  app.post("/items/find", async (c) => {
    const body = z
      .strictObject({ target: targetSchema })
      .safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: z.treeifyError(body.error) }, 400);
    const ids = await targetOf(body.data.target);
    return c.json({ count: ids.length, ids: ids.length > MAX_TAGGED_AT_ONCE ? null : ids });
  });

  /**
   * Put tags on articles and take others off: one, or everything in a list or a
   * search. What is recorded is which articles they were. The same list asked
   * for tomorrow is another one.
   *
   * A tag goes on the articles named and on no other report of the same story,
   * like a star.
   */
  app.post("/items/tags", async (c) => {
    const body = tagItemsSchema.safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: z.treeifyError(body.error) }, 400);
    const { target, add, remove } = body.data;
    const ids = await targetOf(target);
    if (ids.length > MAX_TAGGED_AT_ONCE) {
      return c.json(
        { error: `${ids.length} articles are more than ${MAX_TAGGED_AT_ONCE} at once` },
        400,
      );
    }
    return c.json(await tagging.tagItems(ids, add, remove));
  });

  app.get("/tags", async (c) => c.json({ tags: await listTags(rawSql, DEFAULT_USER_ID) }));

  /**
   * The tags of these articles as they are now, for a list that is on the
   * screen already. In the body only because so many ids do not fit an address.
   */
  app.post("/tags/of-items", async (c) => {
    const body = z
      .strictObject({ ids: itemIdsSchema.max(MAX_TAGGED_AT_ONCE) })
      .safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: z.treeifyError(body.error) }, 400);
    const tags = await tagsOfItems(rawSql, DEFAULT_USER_ID, body.data.ids);
    return c.json({ tags: Object.fromEntries(tags) });
  });

  app.post("/tags", async (c) => {
    const body = z
      .strictObject({ name: tagNameSchema, byModel: z.boolean().default(false) })
      .safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: z.treeifyError(body.error) }, 400);
    return c.json(await tagging.create(body.data.name, body.data.byModel), 201);
  });

  /**
   * Words the model has suggested often enough to be worth a decision.
   *
   * Before the routes with an id, and none of these is a tag yet (D28).
   */
  app.get("/tags/suggestions", async (c) =>
    c.json({ suggestions: await enrichment.suggestionsForReview() }),
  );

  /** Take a suggestion up: a tag, and one that the model may attach from now on. */
  app.post("/tags/suggestions/:slug/approve", async (c) => {
    const slug = c.req.param("slug");
    if (!(await suggestionExists(rawSql, slug)) && !(await tagNamed(slug))) {
      return c.json({ error: "not found" }, 404);
    }
    await tagging.approve(slug);
    return c.json({ suggestion: { slug, status: "approved" } });
  });

  /**
   * Answer a suggestion with no. Refused when there is a tag of that name: it
   * may be on articles, and it is DELETE /tags/:id that takes one off them.
   */
  app.post("/tags/suggestions/:slug/reject", async (c) => {
    const slug = c.req.param("slug");
    const tag = await tagNamed(slug);
    if (tag) throw new TagNameTakenError(tag);
    if (!(await rejectSuggestion(rawSql, slug))) return c.json({ error: "not found" }, 404);
    return c.json({ suggestion: { slug, status: "rejected" } });
  });

  async function tagNamed(name: string): Promise<{ id: string; name: string } | null> {
    const key = tagKey(name);
    const known = (await readTags(rawSql)).find(
      ({ value }) => !value.deleted && tagKey(value.tag.name) === key,
    );
    return known ? { id: known.tagId, name: known.value.tag.name } : null;
  }

  const tagIdSchema = z.uuid();
  /** The tag in the address. What is no id cannot be one of a tag. */
  function tagIdOf(c: Context): string {
    const id = tagIdSchema.safeParse(c.req.param("id"));
    if (!id.success) throw new NoSuchTagError("not found");
    return id.data;
  }

  app.patch("/tags/:id", async (c) => {
    const body = z
      .strictObject({ name: tagNameSchema.optional(), byModel: z.boolean().optional() })
      .refine(({ name, byModel }) => (name ?? byModel) !== undefined, "nothing to change")
      .safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: z.treeifyError(body.error) }, 400);
    return c.json(await tagging.change(tagIdOf(c), body.data));
  });

  app.delete("/tags/:id", async (c) => c.json(await tagging.remove(tagIdOf(c))));

  /** Put another tag on everything that carries this one, and delete this one. */
  app.post("/tags/:id/merge", async (c) => {
    const id = tagIdOf(c);
    const body = z
      .strictObject({ into: z.uuid() })
      .refine(({ into }) => into !== id, "a tag cannot be merged into itself")
      .safeParse(await c.req.json().catch(() => undefined));
    if (!body.success) return c.json({ error: z.treeifyError(body.error) }, 400);
    return c.json(await tagging.merge(id, body.data.into));
  });

  /** Take back what one of the requests above did, by the `op` it answered with. */
  app.post("/tag-ops/:op/undo", async (c) => {
    const op = z.uuid().safeParse(c.req.param("op"));
    if (!op.success) return c.json({ error: "not found" }, 404);
    return c.json(await tagging.undo(op.data));
  });

  /** What is configured and what is not, so nobody debugs a component they never enabled. */
  app.get("/doctor", async (c) => {
    const extensions = await db.execute<{ extname: string; extversion: string }>(
      sql`SELECT extname, extversion FROM pg_extension WHERE extname = 'vector'`,
    );
    const [counts] = await db
      .select({
        sources: sql<number>`(SELECT count(*)::int FROM ${sources})`,
        items: sql<number>`(SELECT count(*)::int FROM ${items})`,
        degraded: sql<number>`(SELECT count(*)::int FROM ${sources} WHERE status = 'degraded')`,
      })
      .from(sql`(SELECT 1) AS t`);

    const embeddingStatus = await embeddings.status();

    return c.json({
      database: { extensions: [...extensions] },
      storage: loads.last(),
      counts,
      features: {
        collector: config.COLLECTOR_ENABLED
          ? { enabled: true }
          : { enabled: false, reason: "COLLECTOR_ENABLED=false: tsuzuri collect fetches instead" },
        embeddings: {
          enabled: embeddingStatus.state === "ready",
          ...embeddingStatus,
        },
        scoring: await interest.status(),
        clustering: await clustering.status(),
        llm: await enrichment.status(),
        headless: { enabled: false, reason: "not implemented until P6" },
      },
      sourceKinds: [...registry.keys()],
    });
  });

  return app;
}
