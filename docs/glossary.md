# Glossary

The vocabulary this project is written in. It exists because several of these words are ordinary English that could reasonably mean two things here, and a term that drifts takes the implementation with it.

Rules for this file:

- One meaning per term. Where a word already carries two, the collision is written down and one of the two meanings gets a qualifier it must always be used with.
- Every term names where it lives — a table, a type, an endpoint — so a definition can be checked rather than believed.
- Terms for phases that are not built yet are defined here anyway. The point is to fix them before they are implemented, not after.

## Terms that collide

These are the ones to be careful with. Each pair is two genuinely different things that a single English word would cover.

### cluster

- cluster, unqualified, means a set of items reporting the same story. One event arriving through ten subscriptions is one cluster. It is what `digest` groups by. Table `clusters`, phase P3.
- interest cluster means a group of vectors derived from your own reading history, representing one of your interests. There are five to ten of them per user, and a new item's interest score is its similarity to the nearest one. It contains no items and is never shown to you. Phase P3.
- Never write "cluster" when the interest kind is meant. Always "interest cluster".

### model

- embedding model turns text into a vector. Together with any requested output width (`EMBEDDING_DIMENSIONS`), its identity fixes the vector dimension, so both are recorded in `embedding_model` and changing either means re-embedding everything.
- chat model produces text: summaries, tags. It can be changed freely, because nothing on disk is shaped by it. Phase P3.
- "model" alone is ambiguous and should not appear in code or docs. Configuration says so too: `EMBEDDING_MODEL`, and later `CHAT_MODEL`.

### score

- search score is the RRF value a `/search` result carries. It orders one result set and means nothing across queries.
- text score is how often the terms occur in an article, normalised by its length. It exists only as an input to the text arm's rank.
- vector distance is cosine distance from pgvector. Lower is closer, which is the opposite direction from every other number here.
- interest score is how much a given item matches your reading history, independent of any query. Phase P3.
- Anywhere all four could be meant, use the qualified name.

### provider

- A provider is an external dependency behind an interface, chosen by configuration, defaulting to off or to something that works anywhere.
- embedding provider, chat provider, storage provider, notifier and exporter are separate interfaces that share the pattern. They are never referred to collectively as "the provider".

### source

- Source, capitalised, is the TypeScript interface that turns a subscription into items. Feeds, YAML rules and plugins are implementations of it. Defined in `packages/core/src/source.ts`.
- subscription is one row in the `sources` table: a URL you subscribed to, with its schedule and health.
- The table is called `sources` for historical reasons and stays that way. In prose and in user-facing output, a row is a subscription, and "source" on its own refers to the interface.

### label

- label is a name a person files a subscription under, such as "News". A subscription has any number of them. A label has no identity beyond its name and exists while a subscription carries it. Column `sources.labels`. An OPML folder becomes one on import, and is written from one on export.
- tag is a name on articles, put there by a person, or by a model that was allowed to. Unlike a label it has an id, so its name can change under everything that carries it. Table `tags`.
- decision is a person's word on one tag and one article: on, or off. It goes before what a model attached. Table `tag_decisions`.
- operation is what a person changed about tags in one go, however many articles it was, and is taken back as one.
- suggestion is a word a model proposed as a tag, before anybody took it up. Table `tag_vocabulary`.
- rejection is a person's word that a suggestion is not wanted as a tag. Table `tag_rejections`. It is not a decision, which is about a tag there is.
- Never write "tag" for a subscription or "label" for an article. The column `tag_vocabulary.label` is the display text of a suggestion and has nothing to do with labels.

## Ingest

- ingest is fetching and storing. It is responsible only for not losing articles, and it runs whether or not any AI is configured.
- enrich is everything derived from an article after it is stored: embeddings, summaries, tags, scores. It is asynchronous, re-runnable over history, and entirely optional. The separation is why an LLM outage cannot cost you articles.
- item is one article. Items are global rather than per-subscription, because the same article genuinely arrives through several subscriptions and read state has to be per article. Table `items`.
- item identity is the SHA-256 of the canonical URL, and it is the item's primary key. Deliberately not the feed's `<guid>`, because feeds that mutate their own guid on every fetch would otherwise look like a flood of new articles.
- canonical URL is the identity form of a URL: scheme forced to https, host lowercased, tracking parameters removed, parameters sorted, trailing slash and fragment dropped. Used only for deduplication.
- resolved URL is the form actually fetched and linked. It keeps its original scheme, because http-only sites exist and "upgrading" them breaks the fetch. Never use one where the other is meant.
- content hash is the SHA-256 of a fetched response body, and it is the real change-detection gate. Conditional GET is sent as well, but many servers ignore it and CDNs rewrite ETags.
- search text is the plain text derived from an article's title and body, and the only column full-text search looks at. Column `items.search_text`.
- estimated date marks an item whose `published_at` is the fetch time because the source gave no usable date. Ranking must not treat a guess as breaking news. Column `items.published_at_estimated`.
- source kind is which implementation handles a subscription: `feed`, `external`, `rule` or `plugin`. Adding one must not require changes outside the source layer.
- source status is whether a subscription is producing items: `active`, `degraded`, `unsupported`, `disabled`. `unsupported` specifically means nothing is broken and a component the subscription needs is not installed, which is why it is not a failure. `disabled` is the one a person decides: not fetched, items kept. It is recorded with the subscription, while the other three are what the collector found and live in its state.
- rule is what a person writes to say how a subscription turns what it fetches into items. It is the subscription's configuration, column `sources.config`, recorded with it as an event. The YAML file it is written in is only a way to hand it over. Defined in `packages/core/src/rule.ts`, written up in `docs/rules.md`.
- row is one piece of what was fetched that becomes one item: an entry of a feed, an element of a page, or a value in the answer of an API. Not a row of a table; where both could be meant, that one is a database row.
- selector is an expression in a rule that finds a value in a row.
- secret is a key or password a rule needs and only names. The value is in the environment of whoever fetches, bound to one origin, and is in no event, state or item.
- event is one recorded action of a person, appended to storage: subscribing, changing a subscription, unsubscribing, setting or taking back a mark on an item, or anything about tags. Not a log line. What is subscribed to, marked and tagged is the fold of these events, and the `sources`, `item_state`, `tags` and `tag_decisions` tables are derived from it.
- mark is what a person says about an item: read, starred, skipped. Each is on or off, independently of the others, and when it is on it has the time it was set. Columns `read_at`, `starred_at` and `skipped_at` of `item_state`. "Mark" is not used for a tag or a label.
- round is one run of everything the daemon otherwise does in loops: fetch, load, embed, cluster, score, enrich. `apps/daemon/src/round.ts`.
- item state is all the marks of one person on one item. Table `item_state`.
- journal is the part of the daemon that records one kind of action: into the spool, into PostgreSQL to be shown, and into storage. There is one for marks and one for tags.
- spool is the local file where the events of a journal wait until they are written to storage. An event is in the spool before the request that made it is answered. Directory `SPOOL_DIR`. With `SPOOL_ENABLED=false` there is none, and an event is in storage before the request is answered.

## Embeddings

- embedding is a fixed-length vector representing an article's meaning. Two articles about the same thing have vectors close together, which is what makes paraphrase searchable. Table `item_embeddings`.
- dimension is the length of that vector: the model's native width, or the narrower width it was asked for. pgvector fixes it in the column definition, which is the root of every constraint below.
- active model is the one embedding model an instance is using. There is exactly one, recorded in `embedding_model`. Vectors from two models must never share a column, even when their dimensions happen to match, because the spaces are unrelated and distances between them are meaningless.
- backfill is embedding items that have no vector yet. It is incremental, resumable, and destroys nothing. An item needs backfilling exactly when it has no row in `item_embeddings`, so newly ingested items are picked up without any queue.
- reindex is switching the active model: clear the vectors, change the dimension, backfill. It destroys every existing vector by definition. `tsuzuri reindex --embedding-model <name>`.
- The distinction matters at the command line. The daemon backfills on its own, continuously, so `tsuzuri reindex` with no flag only reports how far along it is; `tsuzuri reindex --embedding-model` rebuilds. One is safe to run at any time and the other destroys every vector.

## Search

- hybrid search is one query answered by two independent retrievers whose results are fused. Neither is a fallback for the other.
- text arm is the full-text side. It finds exact strings, which is what proper nouns and product names need.
- search key is the form in which texts and terms are compared: NFKC, lower case, with a mark on both sides of every word. SQL function `search_key`.
- gram is what the index stores of a key: a whole word, or two neighbouring characters where the script has no spaces. The index names candidates by their grams; whether an article matches is decided by looking for the term in its key.
- vector arm is the pgvector side. It finds things that mean the same, which is what paraphrase needs.
- RRF, Reciprocal Rank Fusion, combines the two arms by rank rather than by score, as `sum(1 / (k + rank))` with `k = 60`. Rank rather than score because counts and pgvector's distances are not on comparable scales and never will be.
- rank is an arm's ordinal position, one-based. score is that arm's raw number. RRF consumes ranks; scores only produce them.
- candidate depth is how many rows each arm contributes to fusion before the final limit is applied. Larger than the requested limit, because an item ranked poorly by one arm and well by the other must still be reachable.
- text-only mode is a search running with the vector arm withdrawn, because no model is configured, the configured model does not match the stored one, or the query could not be embedded. Responses say which.

## Enrichment

Phase P3. Defined here so the terms are fixed before anything implements them.

- enrichment is one derived artefact attached to an item: a summary, a tag set, a score. It records the model and prompt version that produced it, so a prompt change can be replayed over history. Summaries and tag sets are kept in storage too, like embeddings (`derived/`). Table `enrichments`.
- interest profile is the set of interest clusters for a user, rebuilt periodically from interaction history with time decay. Multiple clusters rather than one centroid, because a single average of several unrelated interests lands on a point that is none of them.
- glance is a read that nobody opened the article for: its picture was on the screen, in a list that is looked through. It counts as read everywhere, in unread counts and when a story is read as a whole, and is no signal. Opening the article later makes it a read like any other. `item_state.glanced`, and `glanced` in the payload of a `read` event.
- signal is one recorded interaction that interest scoring reads: a star, a read that is more than a glance, or a skip. Its strength is a fixed weight for its kind multiplied by a decay from the timestamp in `item_state`. It is not a table, and the word names the reading of a row rather than a row: `item_state` keeps current state, the fold of the events in storage, because scoring needs when something happened and not how many times.
- representative is the one member of a cluster shown when a list is collapsed. It is a property of the cluster, `clusters.representative_item_id`, not of the item, and it can change as members arrive.
- unread count is the number of rows a list would show with only the unread, so it reaches zero when the list is empty. For everything and for a label it counts stories; for one subscription it counts items, because that list is not collapsed. `GET /unread`.
- collapse is to render a list with one row per cluster instead of one row per item. A display decision made per request: the stored rows are identical either way, which is what makes expanding a collapsed list free.
- SimHash is a 64-bit fingerprint of an item's search text, where similar text produces hashes differing in few bits. Column `item_simhash.simhash`. It is the second of clustering's two signals and the only one that needs no embedding model, which is what lets clustering partly work on an install with no AI configured.
- tag vocabulary is the closed set of tags a model may choose from: those a person approved or allowed it to use. Tagging is a classification task against this set, never free generation, because free tags diverge until they are useless for filtering. What it proposes beside them is a suggestion.
- digest is a summary of a period built over clusters: the stories that happened, one entry each, rather than the articles that arrived. It requires both clustering and summarisation, which is why it does not exist before P3.
- exploration slot is a fraction of a ranked list reserved for items that scoring did not choose, so that ranking on your own history does not close the loop on itself.

## Interfaces

- API contract is the set of Zod schemas in `packages/api` describing the daemon's JSON responses. Clients take their types from it; the daemon is tested against it. It is not a third source of truth precisely because of that test — without it the schemas would drift from the handlers as freely as the hand-written copies they replaced.
- daemon is the only writer. Every interface is a client of its JSON API, which is what stops one of them growing behaviour the others lack.
- CLI, web UI and MCP server are those clients.
- scope is what a list in the web UI is of: everything, a label or a feed. Type `Scope` in `apps/web/src/reading/scope.ts`. Not the `scope` of a mark in the API, which says whether a read is carried to the story's other reports.
- view is how a scope's list looks: display mode, order and headings. Kept in the browser. Type `View` in `apps/web/src/reading/view.ts`.
- MCP server is the agent-facing interface. It is designed rather than transliterated from the CLI, because an agent's useful granularity is not a human's.
- list response is any MCP result carrying more than one article. Ids in them are abbreviated to twelve characters, which every tool accepts in place of a full id because the daemon resolves unique prefixes. The rule is that none of them carry article body text: full text costs a deliberate `get_article` call, so a broad query cannot exhaust an agent's context before it has chosen what to read. What they do carry is whatever the agent needs to choose — for `search_articles`, id, title, summary, score, url, published time and a bounded match snippet; `list_sources` carries subscription fields instead.
- exporter sends one article somewhere outside tsuzuri, chosen by configuration and defaulting to none. Distinct from notifier, and the distinction is the unit: a notifier delivers a digest on a schedule, an exporter delivers one article on request.
- summary source is whether the summary in a response came from the feed or from a chat model. Reported as a field because with no chat model configured both are simply "the summary", and a caller cannot otherwise tell whether enrichment is doing anything.
- doctor reports what is enabled and what is not. On a self-hosted product, not knowing which half of the system you turned on is the largest source of friction, so it is a first-class command rather than a diagnostic afterthought.
