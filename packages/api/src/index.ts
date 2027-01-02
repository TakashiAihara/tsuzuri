import { z } from "zod";

/**
 * The daemon's JSON API, as a contract both sides can see.
 *
 * The CLI and the MCP server are HTTP clients with no dependency on the daemon
 * package, which is worth keeping — they should not be able to reach past the
 * API. What that cost, until this package existed, was that each of them
 * declared its own copy of every response shape, and nothing failed to compile
 * when the daemon changed one. The copies had already drifted: the CLI typed
 * `state` as a bare string where the daemon has a union.
 *
 * Shared types alone would not fix that. They would be a third declaration,
 * free to drift from the handlers in the same way. What makes this hold is
 * api.contract.test.ts, which drives the real daemon and parses its real
 * responses through these schemas — so a handler that stops matching fails a
 * test rather than a client at runtime.
 *
 * Schemas rather than types because the checking has to happen at runtime to be
 * worth anything; the types are inferred from them.
 *
 * Closed shapes use strictObject, not object. Zod's object() strips unknown
 * keys and succeeds, so the contract test would catch a field that disappeared
 * and miss one that appeared -- including a handler that started returning an
 * article's body in a listing, which is the one thing the MCP surface promises
 * not to do. Genuinely open values (a source's config, an error payload, ingest
 * outcomes) stay permissive on purpose.
 */

export const sourceStatusSchema = z.enum(["active", "degraded", "unsupported", "disabled"]);

/** One subscription, as the API renders it. */
export const sourceSchema = z.strictObject({
  id: z.string(),
  userId: z.string(),
  kind: z.enum(["feed", "external", "rule", "plugin"]),
  url: z.string(),
  title: z.string().nullable(),
  siteUrl: z.string().nullable(),
  config: z.record(z.string(), z.unknown()),
  status: sourceStatusSchema,
  /** Names the person files this subscription under. Not article tags. */
  labels: z.array(z.string()),
  etag: z.string().nullable(),
  lastModified: z.string().nullable(),
  contentHash: z.string().nullable(),
  fetchIntervalSeconds: z.number(),
  nextFetchAt: z.string(),
  lastFetchedAt: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
  consecutiveFailures: z.number(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Source = z.infer<typeof sourceSchema>;

/**
 * A change to a subscription, as PATCH /sources/:id takes it. What is left out
 * stays as it is.
 */
export type SourcePatch = {
  /** The whole rule, not a difference. `{}` takes it away. */
  config?: Record<string, unknown>;
  /** true stops fetching it and keeps its items; false starts it again. */
  disabled?: boolean;
  /**
   * Names to add and to remove, not the new set, so that two clients changing
   * one subscription do not undo each other.
   */
  labels?: { add?: string[]; remove?: string[] };
};

/** What POST /sources takes. */
export type AddSourceRequest = {
  url: string;
  /** `feed` when left out. */
  kind?: Source["kind"];
  /** The subscription's rule; see docs/rules.md. */
  config?: Record<string, unknown>;
  title?: string;
  labels?: string[];
  fetchIntervalSeconds?: number;
};

/** What POST /sources/preview takes: a subscription as far as it is about fetching. */
export type PreviewRequest = Pick<AddSourceRequest, "url" | "kind" | "config">;

/** An article as a subscription would deliver it. It is not stored and has no id. */
export const previewItemSchema = z.strictObject({
  url: z.string(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  publishedAt: z.string(),
  /** True when the source gave no date that could be read. */
  publishedAtEstimated: z.boolean(),
  summary: z.string().nullable(),
  imageUrl: z.string().nullable(),
  contentHtml: z.string().nullable(),
});
export type PreviewItem = z.infer<typeof previewItemSchema>;
export const previewResponseSchema = z.strictObject({ items: z.array(previewItemSchema) });
export type PreviewResponse = z.infer<typeof previewResponseSchema>;

/**
 * A tag on an article. `by` says whose doing it is: the person's, or a model's
 * that the person has not decided about.
 */
export const tagOnItemSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  by: z.enum(["person", "model"]),
});
export type TagOnItem = z.infer<typeof tagOnItemSchema>;

/**
 * What every listing says about an item beside its text. The same on a
 * search hit, so that a client can draw one row for both.
 */
const listedFields = {
  readAt: z.string().nullable(),
  starredAt: z.string().nullable(),
  /** The subscriptions that carry it, the one it came from first. */
  sourceIds: z.array(z.string()),
  /** The picture its subscription names, or else the first one in the body. */
  imageUrl: z.string().nullable(),
  /** By name. */
  tags: z.array(tagOnItemSchema),
};

/** An item in a listing: no body, because listings are read in bulk. */
export const itemSummarySchema = z.strictObject({
  id: z.string(),
  url: z.string(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  publishedAt: z.string(),
  publishedAtEstimated: z.boolean(),
  summary: z.string().nullable(),
  /**
   * Which of the two summaries this is: the one a chat model wrote for the
   * current prompt, or the one the feed supplied.
   *
   * Without it "is enrichment doing anything" cannot be answered from a
   * response -- the same failure `mode` and `reason` exist to prevent on a
   * search. An item with no summary at all reports `feed`, because the feed is
   * the only source that could have supplied one (D35).
   */
  summarySource: z.enum(["feed", "model"]),
  ...listedFields,
  /**
   * How many items report the same story, this one included. 1 means it is
   * alone, or clustering is off. Above 1, a collapsed listing is showing this
   * row in place of the others.
   */
  clusterSize: z.number(),
});
export type ItemSummary = z.infer<typeof itemSummarySchema>;

/** One article in full. */
export const itemSchema = z.strictObject({
  id: z.string(),
  url: z.string(),
  canonicalUrl: z.string(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  guid: z.string().nullable(),
  publishedAt: z.string(),
  publishedAtEstimated: z.boolean(),
  contentHtml: z.string().nullable(),
  summary: z.string().nullable(),
  /** The picture its subscription names. What a list shows is in `listedFields`. */
  imageUrl: z.string().nullable(),
  searchText: z.string(),
  rawHtmlKey: z.string().nullable(),
  fetchedAt: z.string(),
  createdAt: z.string(),
});
export type Item = z.infer<typeof itemSchema>;

/**
 * What a chat model has said about an article.
 *
 * Carried on GET /items/:id because a summary and a translation that nothing
 * reads is not enrichment, it is cost. The tags it attached are among the
 * item's `tags`, with the ones a person put there. `summarySource` is the same
 * field the listing carries, and the same reason: a reader cannot tell the
 * feed's summary from the model's without it.
 *
 * The object is always present; `summary` is the model's and null when no model
 * has written one, with `summarySource: "feed"` telling a caller to show the
 * article's own summary instead.
 */
export const itemEnrichmentSchema = z.strictObject({
  summary: z.string().nullable(),
  summarySource: z.enum(["feed", "model"]),
  /** Title and summary translated, with the language they are in. */
  translation: z.strictObject({ lang: z.string(), title: z.string(), text: z.string() }).nullable(),
});
export type ItemEnrichment = z.infer<typeof itemEnrichmentSchema>;

export const itemStateSchema = z.strictObject({
  userId: z.string(),
  itemId: z.string(),
  readAt: z.string().nullable(),
  starredAt: z.string().nullable(),
  skippedAt: z.string().nullable(),
  savedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type ItemState = z.infer<typeof itemStateSchema>;

/**
 * One search hit.
 *
 * Carries both arms' ranks rather than only the fused score: ranking is the
 * part of search most likely to be wrong, and a number with no provenance
 * cannot be tuned. `vectorRank` is null when the vector arm did not run or did
 * not reach this item.
 */
export const searchHitSchema = z.strictObject({
  id: z.string(),
  url: z.string(),
  title: z.string().nullable(),
  publishedAt: z.string(),
  summary: z.string().nullable(),
  /** As on itemSummarySchema. */
  summarySource: z.enum(["feed", "model"]),
  ...listedFields,
  snippet: z.string().nullable(),
  rrf: z.number(),
  textRank: z.number().nullable(),
  vectorRank: z.number().nullable(),
});
export type SearchHit = z.infer<typeof searchHitSchema>;

/**
 * `mode` says whether the vector arm ran, and `reason` says why not.
 *
 * An empty result set cannot distinguish "nothing matched" from "half the
 * search was switched off", so the response says which.
 */
export const searchResponseSchema = z.strictObject({
  mode: z.enum(["hybrid", "text-only"]),
  reason: z.string().optional(),
  results: z.array(searchHitSchema),
  /** As on itemsResponseSchema. */
  asOf: z.string(),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;

export const embeddingCountsSchema = z.strictObject({
  total: z.number(),
  embedded: z.number(),
  pending: z.number(),
  failed: z.number(),
});

export const embeddingStatusSchema = z.strictObject({
  state: z.enum(["disabled", "uninitialised", "ready", "mismatch"]),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  dimensions: z.number().nullable(),
  message: z.string().optional(),
  reindexing: z.boolean(),
  lastReindexError: z.string().nullable(),
  counts: embeddingCountsSchema,
});
export type EmbeddingStatus = z.infer<typeof embeddingStatusSchema>;

/**
 * Why a listing came back in date order rather than ranked.
 *
 * Scoring switched off, no embedding model, a model mismatch, too little
 * history and a profile that has not been built yet all produce the same list,
 * so the list cannot say which happened. Same argument as `mode` and `reason`
 * on a search response, and the same shape.
 */
export const scoringStateSchema = z.union([
  z.strictObject({
    active: z.literal(true),
    signals: z.number(),
    required: z.number(),
    clusters: z.number(),
  }),
  z.strictObject({
    active: z.literal(false),
    reason: z.string(),
    signals: z.number(),
    required: z.number(),
  }),
]);
export type ScoringState = z.infer<typeof scoringStateSchema>;

/**
 * An item in a ranked listing.
 *
 * `interest` is the fused score and `exploration` marks a row the score did not
 * choose. The flag is not decoration: without it, an item that ranking did not
 * pick is indistinguishable from a ranking bug.
 */
export const rankedItemSchema = z.strictObject({
  id: z.string(),
  url: z.string(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  publishedAt: z.string(),
  publishedAtEstimated: z.boolean(),
  summary: z.string().nullable(),
  /** As on itemSummarySchema. */
  summarySource: z.enum(["feed", "model"]),
  ...listedFields,
  interest: z.number(),
  affinitySimilarity: z.number(),
  exploration: z.boolean(),
  /** As on itemSummarySchema. */
  clusterSize: z.number(),
});
export type RankedItem = z.infer<typeof rankedItemSchema>;

/**
 * Written out as two closed shapes rather than an intersection with
 * `scoringStateSchema`. Intersecting a strictObject with anything rejects every
 * key the other side adds, so the strictness that catches a field appearing --
 * the reason these schemas are closed at all -- would have had to be given up.
 */
export const interestStatusSchema = z.union([
  z.strictObject({
    // literal(true): the daemon cannot report active scoring while the feature
    // is off, and a client type that admits the combination invites handling
    // for a state that never occurs.
    enabled: z.literal(true),
    builtAt: z.string().nullable(),
    active: z.literal(true),
    signals: z.number(),
    required: z.number(),
    clusters: z.number(),
  }),
  z.strictObject({
    enabled: z.boolean(),
    builtAt: z.string().nullable(),
    active: z.literal(false),
    reason: z.string(),
    signals: z.number(),
    required: z.number(),
  }),
]);
export type InterestStatus = z.infer<typeof interestStatusSchema>;

export const rebuildInterestResponseSchema = z.strictObject({
  clusters: z.number(),
  signals: z.number(),
});

export const sourcesResponseSchema = z.strictObject({ sources: z.array(sourceSchema) });
export const sourceResponseSchema = z.strictObject({ source: sourceSchema });
/**
 * `asOf` is when the list was read, by the database's clock. Marking the list
 * read hands it back as `until`, so that what arrived since stays unread.
 */
export const itemsResponseSchema = z.strictObject({
  items: z.array(itemSummarySchema),
  asOf: z.string(),
});
export type ItemsResponse = z.infer<typeof itemsResponseSchema>;
/**
 * A ranked listing.
 *
 * A separate shape from `itemsResponseSchema` rather than optional fields on
 * it. A caller asking for date order gets no score, and a score that is
 * sometimes absent would have to be defended at every use.
 */
export const rankedItemsResponseSchema = z.strictObject({
  items: z.array(rankedItemSchema),
  scoring: scoringStateSchema,
  /** As on itemsResponseSchema. */
  asOf: z.string(),
});
export type RankedItemsResponse = z.infer<typeof rankedItemsResponseSchema>;
export const itemResponseSchema = z.strictObject({
  item: itemSchema,
  enrichment: itemEnrichmentSchema,
  ...listedFields,
});
export type ItemResponse = z.infer<typeof itemResponseSchema>;
export const itemStateResponseSchema = z.strictObject({
  state: itemStateSchema,
  /** The other reports of the same story that the read was carried to. */
  story: z.array(z.string()),
});
export type ItemStateResponse = z.infer<typeof itemStateResponseSchema>;

/** Which items a change to many of them touched: handed back, it undoes the change. */
export const changedItemsResponseSchema = z.strictObject({ changed: z.array(z.string()) });
export type ChangedItemsResponse = z.infer<typeof changedItemsResponseSchema>;

/**
 * How many rows each list would show with only the unread. Labels and
 * subscriptions with nothing unread are left out. Those of a tag are on
 * GET /tags.
 */
export const unreadResponseSchema = z.strictObject({
  total: z.number(),
  labels: z.array(z.strictObject({ label: z.string(), unread: z.number() })),
  sources: z.array(z.strictObject({ id: z.string(), unread: z.number() })),
});
export type UnreadResponse = z.infer<typeof unreadResponseSchema>;

export const importOpmlResponseSchema = z.strictObject({
  imported: z.number(),
  /** Feeds already subscribed to, the relabelled ones included. */
  skipped: z.number(),
  /** Feeds already subscribed to that gained a label from this file. */
  relabelled: z.number(),
  /** Addresses in the file that are not usable as a feed URL. */
  rejected: z.array(z.string()),
  sources: z.array(z.strictObject({ id: z.string(), url: z.string() })),
});
export type ImportOpmlResponse = z.infer<typeof importOpmlResponseSchema>;

/** An object the loader stopped at; it and every later key stay pending. */
const loadStoppedAtSchema = z.strictObject({ key: z.string(), error: z.string() });

export const ingestRunResponseSchema = z.strictObject({
  polled: z.number(),
  inserted: z.number(),
  failed: z.number(),
  outcomes: z.array(z.unknown()),
  /** Where the last load stopped, when it did; later objects wait for it. */
  stoppedAt: loadStoppedAtSchema.nullable(),
});
export type IngestRunResponse = z.infer<typeof ingestRunResponseSchema>;

export const rebuildResponseSchema = z.strictObject({
  objects: z.number(),
  inserted: z.number(),
  linked: z.number(),
  rejected: z.number(),
  stoppedAt: loadStoppedAtSchema.nullable(),
});
export type RebuildResponse = z.infer<typeof rebuildResponseSchema>;

/** GET /doctor's `storage`: the last loader run, null until one has finished. */
export const doctorStorageSchema = z
  .strictObject({
    at: z.string(),
    ...rebuildResponseSchema.shape,
  })
  .nullable();
export type DoctorStorage = z.infer<typeof doctorStorageSchema>;

/** Every error the API returns has this shape, whatever the status. */
export const errorResponseSchema = z.strictObject({ error: z.unknown() });

/** A tag, with how much is under it. */
export const tagSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  /** Whether a model may attach it. */
  byModel: z.boolean(),
  createdAt: z.string(),
  /** Rows of its list, which shows every article that carries it and collapses none. */
  items: z.number(),
  unread: z.number(),
});
export type Tag = z.infer<typeof tagSchema>;

/** Every tag, by name. */
export const tagsResponseSchema = z.strictObject({ tags: z.array(tagSchema) });
export type TagsResponse = z.infer<typeof tagsResponseSchema>;

/**
 * What a change to tags did. POST /tag-ops/:op/undo with its `op` takes it
 * back, all but what was changed again since. `op` is null when there was
 * nothing to change. `changed` is how many articles look different for it.
 */
export const tagOperationSchema = z.strictObject({
  op: z.string().nullable(),
  changed: z.number(),
});
export type TagOperation = z.infer<typeof tagOperationSchema>;
export const tagCreatedSchema = tagOperationSchema.extend({ id: z.string() });
export type TagCreated = z.infer<typeof tagCreatedSchema>;

/** As PATCH /tags/:id takes it. What is left out stays as it is. */
export type TagPatch = { name?: string; byModel?: boolean };

/** A tag by its id, or by its name, which is made when there is none. */
export type TagRef = { id: string } | { name: string };

/**
 * The articles a change is about: these, or all of a list or of a search. The
 * daemon finds the latter two, so that they need not have been loaded.
 */
export type ItemsTarget =
  | { ids: string[] }
  | {
      list: {
        show: "unread" | "all" | "starred";
        /** One of the three, or none for everything. */
        sourceId?: string;
        label?: string;
        tag?: string;
        /** As the list was asked for. */
        collapse?: boolean;
      };
      /** The `asOf` of the list: what arrived since is left alone. */
      until: string;
    }
  | {
      /**
       * Articles that hold every word of `q`. What a search shows beside them,
       * being near in meaning or holding some of the words, is not included.
       */
      search: { q: string; sourceId?: string; label?: string; tag?: string };
      until: string;
    };

/** As POST /items/tags takes it. */
export type TagItemsRequest = { target: ItemsTarget; add?: TagRef[]; remove?: TagRef[] };

/** The tags of the articles asked for, by their ids. One without tags is left out. */
export const tagsOfItemsSchema = z.strictObject({
  tags: z.record(z.string(), z.array(tagOnItemSchema)),
});
export type TagsOfItems = z.infer<typeof tagsOfItemsSchema>;

/**
 * Which articles a target is, for saying so before changing them, or for going
 * on with the same ones after a change that takes them out of the list. Without
 * the ids when there are more than one change takes.
 */
export const itemsFoundSchema = z.strictObject({
  count: z.number(),
  ids: z.array(z.string()).nullable(),
});
export type ItemsFound = z.infer<typeof itemsFoundSchema>;
export { MAX_TAGGED_AT_ONCE } from "./limits.ts";

export const suggestedTagSchema = z.strictObject({
  id: z.string(),
  slug: z.string(),
  label: z.string(),
  status: z.enum(["candidate", "rejected"]),
  observations: z.number(),
});
export type SuggestedTag = z.infer<typeof suggestedTagSchema>;

/**
 * Words the model has suggested often enough to be worth a decision.
 *
 * None of them is a tag. Nothing in this list is attached to an article until
 * somebody approves it, which is why an install that has never run
 * `tsuzuri tags review` has a growing list (D28).
 */
export const suggestedTagsResponseSchema = z.strictObject({
  suggestions: z.array(suggestedTagSchema),
});
export type SuggestedTagsResponse = z.infer<typeof suggestedTagsResponseSchema>;

export const suggestionAnsweredSchema = z.strictObject({
  suggestion: z.strictObject({ slug: z.string(), status: z.enum(["approved", "rejected"]) }),
});
export type SuggestionAnswered = z.infer<typeof suggestionAnsweredSchema>;

/**
 * What one run of the pass or of a rerun did.
 *
 * `bounded` says the hourly spend limit stopped it with candidates waiting,
 * which is otherwise indistinguishable from there being nothing left to do.
 *
 * `forceBefore` is the cutoff a forced rerun measured against, and passing it
 * on the next call is what makes a rerun continue rather than repeat: a row
 * written from that instant on is an answer, one written before it is not.
 *
 * `error` is what cut the run short, if something did: a configuration error or
 * the daemon shutting down. The counts beside it are what was written before
 * it, so this is an answer rather than a failure the caller has to make sense
 * of.
 */
export const enrichRunSchema = z.strictObject({
  items: z.number(),
  summarised: z.number(),
  tagged: z.number(),
  translated: z.number(),
  failed: z.number(),
  bounded: z.boolean(),
  error: z.string().nullable(),
  forceBefore: z.string().nullable(),
});
export type EnrichRunResponse = z.infer<typeof enrichRunSchema>;

export const enrichPruneResponseSchema = z.strictObject({ pruned: z.number() });

/** One body translated on request. */
export const translateResponseSchema = z.strictObject({
  itemId: z.string(),
  lang: z.string(),
  text: z.string(),
  /** True when the stored answer was returned without a call. */
  cached: z.boolean(),
});
export type TranslateResponse = z.infer<typeof translateResponseSchema>;

/**
 * What enrichment is configured with and what it has produced.
 *
 * `promptVersions` is what a rerun would write under and what `enrich prune
 * --keep-current` keeps; they are the code's, not the operator's, which is why
 * doctor reports them rather than accepting them.
 *
 * `lastError` is the last configuration error a pass refused to charge to an
 * item. Those failures are true of every item equally, so nothing in the store
 * records them and without this an install whose model has stopped accepting
 * requests looks exactly like one with nothing to summarise.
 */
export const llmStatusSchema = z.strictObject({
  enabled: z.boolean(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  promptVersions: z.strictObject({
    summary: z.string(),
    tags: z.string(),
    translation: z.string(),
    bodyTranslation: z.string(),
  }),
  counts: z.strictObject({
    summarised: z.number(),
    tagged: z.number(),
    translated: z.number(),
    failed: z.number(),
  }),
  lastError: z.strictObject({ message: z.string(), at: z.string() }).nullable(),
});
export type LlmStatus = z.infer<typeof llmStatusSchema>;

export type EnrichRunRequest = {
  /** A duration back from now, or an absolute instant. */
  since: string;
  kind?: "summary" | "translation" | "tags";
  /**
   * Re-run items the store already holds something for, ignoring any retry
   * backoff.
   *
   * A JSON boolean. A `force=true` query string is what stringbool() reads, and
   * it is what the CLI does not send.
   */
  force?: boolean;
  /**
   * The instant a forced rerun measures against, as the last response returned
   * it. Absent on the first call, which measures against the request time.
   */
  forceBefore?: string;
};

export type ItemStatePatch = {
  read?: boolean;
  starred?: boolean;
  skipped?: boolean;
  /**
   * `cluster` carries a read to every report of the same story; stars and
   * skips stay on the item named. Defaults to `cluster`.
   */
  scope?: "item" | "cluster";
};

/**
 * A change to many items, as POST /items/state takes it: either the items by
 * name, or the unread ones of a list.
 */
export type ItemsStatePatch =
  | {
      read: boolean;
      ids: string[];
      /** As on ItemStatePatch. */
      scope?: "item" | "cluster";
    }
  | {
      read: true;
      /** The `asOf` of the list. */
      until: string;
      /** One of the three, or none for everything. */
      sourceId?: string;
      label?: string;
      tag?: string;
      /** Only what is below, or above, this item in a newest-first list. */
      olderThan?: string;
      newerThan?: string;
    };
