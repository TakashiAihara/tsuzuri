# Parquet store: collector → object storage → viewer

Status: steps 1 to 4 are built; step 5 onward is plan. The open decisions listed at the end were settled on 2026-11-08.

## Summary

- tsuzuri moves from "PostgreSQL is the only store" to three roles: a collector that fetches and appends Parquet files to object storage, the object storage itself as the store of record, and a viewer (daemon, CLI, MCP, Web UI) that reads a PostgreSQL database derived from those files.
- PostgreSQL stays required. It holds the search indexes (full text, pgvector) and everything P2 and P3 built, but every row in it can be rebuilt from storage. Dropping the database and running `tsuzuri rebuild` gives the same reader.
- RSS, Atom, JSON Feed and RDF stay, as one way the collector fetches. Other producers can append items in the same Parquet schema to an inbox, and the viewer picks them up the same way.
- The move is done in seven steps, each one a PR that leaves `main` working. Nothing is rewritten from scratch: ingest changes where it writes, and a loader takes over the writes to PostgreSQL.

## Why

- Backups and durability move to the storage provider instead of being a PostgreSQL dump someone has to run.
- The raw articles can be analysed directly with DuckDB or any Parquet reader, without going through the daemon.
- The record is append-only and keeps each item as the source delivered it (the `raw` column below). When normalisation, extraction or enrichment changes, past items can be reprocessed from what was fetched rather than from what was derived. Retained original HTML pages are a separate matter, issue #9.
- Other collectors can feed the reader by writing files, which a feed (latest run only, capped length) cannot do without losing items fetched between polls.

PostgreSQL is kept rather than reading Parquet directly with DuckDB at view time: DuckDB's full-text search has no morphological analysis and handles Japanese poorly, and fetching from object storage on every page view is slow.

## Fixed constraints

Settled before this plan and not reopened here:

- The store of record is Parquet on S3-compatible storage. Cloudflare R2 is one provider; a local directory (`file://`) is another and is the default for development and tests.
- PostgreSQL is a derived store. Anything that cannot be rebuilt from storage does not live only in PostgreSQL. This is why read and star state move out of it.
- The subscription list lives in storage and is changed from the CLI and the Web UI, with OPML import and export through the same path. No redeploy to add a feed.
- Read and star are appended as events and folded into current state when read. Events are written in batches and compacted daily.
- Items written by other producers into the inbox are an open-source feature of tsuzuri, not a private integration.
- AI stays opt-in (existing constraint). A collector with no AI configured is still a complete feed reader.

## Target shape

```mermaid
flowchart LR
  subgraph collector
    S[scheduler] --> F[feed source]
  end
  F -->|append| IT[(items/*.parquet)]
  EXT[other producers] -->|append| IN[(inbox/*.parquet)]
  UI[CLI / Web UI / MCP] -->|HTTP| DM[daemon API]
  DM -->|append| EV[(events/*.parquet)]
  subgraph storage
    IT
    IN
    EV
    ST[(_state, _runs)]
  end
  S <--> ST
  IT --> L[loader]
  IN --> L
  EV --> L
  L --> PG[(PostgreSQL: derived)]
  PG --> UI
  PG --> W[embed / score / cluster / enrich workers]
```

- Exactly one collector writes a given storage. `_state/collector.json` is overwritten by each run, so two collectors overlapping would each overwrite the other's ETags and recent ids and the next run would refetch everything. `tsuzuri collect` (step 3) is a collector of its own, so the daemon next to it runs with `COLLECTOR_ENABLED=false`.
- The collector never reads or writes PostgreSQL. It reads the subscription list and its own fetch state from storage, so it can run inside the daemon (default, the existing 30-second scheduler) or alone from cron on another host.
- The loader is the only writer of ingested rows into PostgreSQL. It records which storage objects it has loaded, in PostgreSQL; truncating that table makes it load everything again.
- The viewer writes user actions (subscribe, unsubscribe, read, star) to PostgreSQL immediately so the UI reacts, and appends the same action as an event. The event in storage is the record; the PostgreSQL row is a cache of it.
- The P2 and P3 workers (embedding, interest scoring, clustering, enrichment) keep reading and writing PostgreSQL as they do now. Enrichments and embeddings are also appended to storage (step 7), so a rebuild does not re-run the models.

## Storage layout

Names decided 2026-11-08. They are a public contract, because other producers write to `inbox/`.

| Prefix | Content | Written by | Mutability |
|---|---|---|---|
| `items/dt=YYYY-MM-DD/<runId>.parquet` | Items fetched in one collector run, all subscriptions together | collector | append, compacted |
| `inbox/<producer>/dt=YYYY-MM-DD/<id>.parquet` | Items in the same schema from another producer | other producers | append, compacted |
| `events/dt=YYYY-MM-DD/<batchId>.parquet` | Subscription events | viewer | append, compacted |
| `events/dt=YYYY-MM-DD/<batchId>-item-state.parquet` | Item-state events (step 4) | viewer | append, compacted |
| `_runs/<runId>.json` | One record per collector run: requests, items, failures | collector | append, deleted after 30 days |
| `derived/enrichments/`, `derived/item-tags/`, `derived/embeddings/<model>/` | AI outputs (step 7) | daemon and rounds | append |
| `_state/collector.json` | Fetch state per subscription: ETag, Last-Modified, content hash, recent item ids, next due time, failures | collector | overwritten each run |

- One file per flush, not per subscription and not per scheduler tick. The scheduler keeps its 30-second tick and fetches whatever is due, but the collector buffers the normalised items and writes one Parquet file at most every five minutes (and on shutdown), followed by `_state` and `_runs`. That caps objects at 288 a day; a file per tick would be up to 2,880, and a file per subscription thousands. A "run" (`runId`) is one flush. Compaction merges a day into one file. Between flushes the collector advances each subscription's state (next due time, ETag, recent ids) in memory and decides what is due from that, so a subscription fetched at one tick is not fetched again at the next; the flush persists it. A crash loses the buffer and the in-memory state together, and since `_state` was not advanced for those items either, the next fetch writes them again.
- `items` carries `source_id` and `fetched_at` on every row, so the many-to-many `item_sources` table is derived from it. Rows whose `source_id` is not a current subscription still load as items, but get no `item_sources` row; this matches what unsubscribing does today (the `item_sources` rows cascade away, the items stay).
- When the same item id arrives more than once with different content, the row with the earliest `fetched_at` wins, ties broken by object key and then row position. That is what ingest does today (the first stored copy is kept). The loader applies rows in that order, and compaction keeps only the winning row per id, so a normal load and a rebuild end with the same text.
- The collector does not rewrite items it has already written. It keeps the ids of each subscription's recent items in `_state` and skips them. A duplicate that slips past the window (an old item reappearing in a feed) is harmless: the loader's insert is `ON CONFLICT DO NOTHING` today and stays so, and compaction drops exact duplicates.
- `_state` is written after the run's Parquet file, never before. A crash between the two refetches the same items next run, which the previous point makes harmless. The reverse order would advance the ETag past items never stored, which is the failure the current single-transaction ingest exists to prevent.

### Item schema

The Parquet columns are the existing `items` columns that ingest writes (`id`, `url`, `canonical_url`, `title`, `author`, `guid`, `published_at`, `published_at_estimated`, `content_html`, `summary`, `fetched_at`) plus `source_id`, a `schema_version` integer, and `raw`: the item as the source produced it before normalisation (for a feed, the entry's fields as strings, original date text included), serialised as JSON. JSON values (`raw` here, `payload` in events) are stored as STRING columns holding JSON text, not as Parquet MAP or STRUCT, so the column set does not change with what a source returns. `search_text` is not stored: the loader derives it, as ingest does now. Step 2 writes the schema down in `docs/parquet-schema.md` as a public contract, because producers outside this repository write it.

### Events

- One event table, with a `kind` column: `subscribe`, `unsubscribe`, `update_subscription`, `read`, `unread`, `star`, `unstar`, `skip`, `unskip`, and the ones about tags. Columns: `event_id`, `kind`, `user_id`, `at`, `item_id` (item events), `source_id`, `tag` (tag events), a JSON `payload` and `schema_version`. A subscription's `source_id` is generated once, when it is created, and every later event for it carries the same id, so folding recreates `sources` with the ids that `items.source_id` already refers to.
- The payload of `subscribe` and `update_subscription` is the whole subscription as it is after the change: `url`, `kind`, `config`, `title`, `site_url`, `fetch_interval_seconds`, `disabled`, `labels`, `created_at`. That is everything a person decides about it, and nothing the collector finds out. Whole rather than the difference, so that the last event is all there is to know about a subscription and folding needs no merge rules. `config` is opaque to everything but the implementation of `kind`, so a new kind of subscription changes neither the event nor the fold. `unsubscribe` has no payload.
- Subscriptions are events too, rather than one JSON object rewritten on change. A rewritten object needs a conditional write (`If-Match`) to stop the CLI and the Web UI from overwriting each other; appending events needs no coordination and reuses the item-state machinery. Whether the providers and Bun's client support conditional writes was not checked, because this choice does not depend on it.
- Current state is folded per state, not per item: the last of `read`/`unread` sets `read_at`, the last of `star`/`unstar` sets `starred_at`, and the last of `skip`/`unskip` sets `skipped_at`, matching the separate columns of `item_state` (`saved_at` exists but nothing writes it yet; its events are added with whatever first does). Subscriptions fold to the last event per subscription, and an `unsubscribe` removes the subscription from the result, as `DELETE /sources/:id` removes the row today; subscribing to the same URL again creates a new subscription with a new id, so `UNIQUE (user_id, url)` holds after a rebuild. Tags fold to the last event per tag, and to the last decision per tag and article (tags.md). "Last" is by `at`, ties broken by `event_id`. Only the viewer daemon writes events (one per storage, like the collector), so `at` comes from one clock; and since that clock can step back, the daemon never gives a subscription event an `at` at or before the newest one recorded, nor an item-state event one at or before the newest one about the same items. Daily compaction writes a snapshot of current state and drops the events it covers, so a rebuild reads one snapshot plus the days since.
- Subscription events are not buffered: the request that changes a subscription writes its event before it answers. They are rare, and losing one costs a feed rather than a read mark.
- The viewer buffers item-state events and flushes them at most once a minute, only when there are any, and on shutdown. CLI, MCP and Web UI never write events themselves; they call the daemon API, which is the single writer. The buffer is spooled to a local file first, so a process crash or restart loses nothing that was acknowledged to the user. Without the spool, the PostgreSQL row would show an item as read until the next rebuild silently unread it.
- Losing the host's disk inside the flush window does lose up to a minute of actions, or everything since storage last answered. This is accepted: writing to storage before answering would put an object-storage round trip and one tiny object behind every click, and what is at risk is read and star marks, not articles.

## Steps

Each step is one PR that leaves `main` working, with its own end-to-end check. The rebuild check introduced in step 2 is extended by every later step: perform the step's user actions through the API, discard what the step has made derived, run `tsuzuri rebuild`, and compare. In step 2 that is only the ingested rows: the check deletes items no `item_state` row points at (with their `item_sources` and P2/P3 rows), clears the loaded-objects table, rebuilds, and compares; it never deletes items that have state, because in that step `item_state` references `items` with `ON DELETE CASCADE` and state is still only in PostgreSQL. Steps 3 to 6 keep that form and add the tables they make derived (`sources` in step 3, `item_state` in step 4), which the check drops and rebuilds. Until step 7, embeddings, enrichments and tag decisions are still only in PostgreSQL, and they hang off `items` through `ON DELETE CASCADE`, so items with them are not deleted either. From step 7 on nothing in PostgreSQL is primary, and the check drops the whole database.

```mermaid
flowchart LR
  M1[1 storage provider] --> M2[2 collector writes Parquet + loader + rebuild]
  M2 --> M3[3 subscriptions as events]
  M3 --> M4[4 read and star as events]
  M4 --> M5[5 compaction]
  M2 --> M6[6 inbox for other producers]
  M4 --> M7[7 AI outputs in storage]
```

### 1. Storage provider

- `packages/store`: a `Storage` interface (`put`, `get`, `list`, `locate`) with `file://` and `s3://` implementations. Bun's built-in S3 client covers any S3-compatible endpoint, R2 included.
- Configuration: `TSUZURI_STORAGE` is `file://<dir>` or `s3://<bucket>`. Credentials and endpoint are the standard AWS names (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`, `AWS_REGION`); R2 is selected by setting the endpoint. The default is `file://./data`, so a first run works with no configuration and the daemon reads what it wrote. The standalone `tsuzuri collect` (step 3) has no default and refuses to start without `TSUZURI_STORAGE`, because a cron job that lost its environment would otherwise write to a directory nobody reads.
- Parquet write and read helpers on `hyparquet` and `hyparquet-writer` (pure JavaScript). Measured 2026-11-08 with Bun 1.4.3 on linux-x64: `@duckdb/node-api` does not survive `bun build --compile` (it requires every platform's binding at bundle time, and with those marked external the binary still fails with `libduckdb.so: cannot open shared object file`), which would rule out single-binary distribution (issue #17). A compiled binary using `hyparquet-writer` wrote and read back STRING, TIMESTAMP (with a null) and INT32 columns, and DuckDB read the same file with identical values, so users can still analyse it with DuckDB. The step's tests also round-trip BOOLEAN and DOUBLE, nulls in every type, and long Japanese text; JSON goes in STRING columns, so these five types cover the schemas above.
- No behaviour change. Covers issue #9 (object storage for original HTML) at the interface level; retained HTML can use the same provider later.

### 2. Collector writes Parquet, loader fills PostgreSQL, `rebuild`

- `ingestSource` stops inserting into `items` and `item_sources`. A run collects the normalised items of every due subscription and appends one Parquet file, then writes `_state` and `_runs`.
- Fetch state (`etag`, `last_modified`, `content_hash`, `next_fetch_at`, `consecutive_failures`, `last_error`, `last_fetched_at`, `last_success_at`, and the `degraded` status transition) moves from `sources` columns to `_state`, and the collector decides which subscriptions are due from it. The `sources` columns stay readable for `GET /sources` and `doctor`; the loader copies them back from `_state` after each flush. The `sources_due` index stops being used.
- The subscription list still comes from PostgreSQL in this step: the daemon reads all subscriptions (not only due ones) and passes them to the collector as arguments, so the collector code itself never opens a database connection. Step 3 moves the list to storage, after which the collector can run without the daemon.
- New loader worker: lists objects it has not loaded, and for each object inserts its items and item_sources and marks the object loaded in one transaction. Marking it loaded before the rows commit would skip that object's items for good after a crash; loading twice is harmless (row-level idempotency above), so nothing is gained by the other order. Runs after each flush.
- New `tsuzuri rebuild`: clears the loaded-objects table and applies every object again. In this step it does not delete items first: deleting `items` would cascade into `item_state`, which storage does not have yet.
- New `docs/parquet-schema.md`: the item schema, `schema_version` 1.
- Migration `0007` adds the loaded-objects table. The `sources` fetch-state columns stay (this said they would be dropped in step 3): `GET /sources` and `doctor` read them, and since step 3 they are derived like the rest of the row, copied from `_state` after every load and rebuild. Only the unused `sources_due` index is dropped, in step 3.

### 3. Subscriptions as events

Built in two PRs. 3a makes the events the record; 3b lets the collector run without the daemon.

3a:

- `POST /sources`, `PATCH /sources/:id`, `DELETE /sources/:id` and OPML import append subscription events and update `sources` in the same request. OPML export reads current state.
- The daemon folds the events once, at start, and keeps the list in memory; it is their only writer, so the list cannot go stale. Every change is decided against that list, one at a time, and the collector is given it on every tick. PostgreSQL is never asked what is subscribed to.
- `sources` becomes derived: a projection of the list, written whole. Rebuild reads the events again and recreates it, before the items, because an item's link to its subscription is made when its object loads.
- A change is rehearsed in PostgreSQL and rolled back, then written to storage, then shown in PostgreSQL. A value PostgreSQL refuses fails the request before it is recorded, instead of becoming an event no projection can apply; a write storage refuses changes nothing. No transaction is open while storage is written, so a slow one does not hold up loads. What is left is a write that arrived although it was reported as failed, or a projection that failed after it: the daemon reads the events again before the next change, so storage decides. A write can also arrive after that. So the next change that is recorded also records, for every subscription the failed one was about, what it is now, and the late one is then not the last event about it. Only a write that arrives without any change after it shows up at the next start. Should two subscriptions to one URL still end up in storage, the newer one counts, and unsubscribing leaves both.
- An event that cannot be read stops the fold with an error naming its object, and with it fetching, loading and changes to subscriptions; reading and searching go on. Skipping it would drop a subscription, or bring one back, without anybody noticing.
- Status. The person's choice and the collector's finding shared one column, and nothing recorded or even set the choice. Now `disabled` is the person's: set by `PATCH /sources/:id` and `tsuzuri feed disable` / `enable`, recorded in the payload, kept by a rebuild. `active`, `degraded` and `unsupported` stay the collector's, in `_state`. `sources.status` still shows the two as one, `disabled` first; a subscription just enabled shows `active` until the next load copies what the collector last found.
- Labels. A person files a subscription under any number of labels. A label is a value carried by the subscription: no id, no settings, no table, and it exists while a subscription carries it. So labels need no events of their own, and there are no empty labels to keep. The API takes names to add and to remove rather than the new set, so that two clients do not undo each other. Rejected: a label entity with its own events, which only pays once a label has something to hold besides its name (a display mode, an order); it can be added then, keyed by the name. Rejected: reusing `tag_vocabulary`, which is the vocabulary of article tags, proposed by a model and approved by a person.
- OPML. Folders become labels, and a feed gets the name of every folder above it, so what was under an outer folder is still found under it. A feed in several folders gets all of them. Importing again adds what is missing and takes nothing away. Export writes one folder per label, with the feed repeated in each, so exporting and importing gives the same labels; nesting is not kept. OPML has no word for a disabled subscription, so export does not carry it.
- Subscriptions added while step 2 was deployed exist only in `sources`. On the first start after this step, if storage holds no subscription events yet, the daemon writes one `subscribe` event per existing `sources` row before the collector reads the list, with the row's id, `created_at` and `disabled`. Not a data export of old installations (none is needed); it carries the rows step 2 itself created across the switch. Once there are events storage decides: a `sources` row it has never heard of (made by an older version run in between) is removed, and its URL is logged.

3b:

- `tsuzuri collect --due` runs the collector standalone. It folds the subscription list from storage itself, so it needs neither the daemon nor PostgreSQL.
- The collector moves out of the daemon into `packages/collector`, which does not depend on `packages/db`: the CLI can run it without reaching past the API into the daemon, and "the collector never touches PostgreSQL" holds by construction. The daemon and `tsuzuri collect` read the same settings from one schema.
- `COLLECTOR_ENABLED=false` turns the built-in collector off. Nothing in that daemon fetches: `POST /ingest/run` answers 409 and `_state` is neither seeded nor written. No flush there says that something is new either, so the loader looks every five minutes, as often as a collector in the daemon would have flushed.
- The daemon has to have started once on this step, with its collector on, before a standalone collector takes over: that first start records the subscriptions made before it and, on an installation older than step 2, seeds `_state` with their ETags and backoff. Without the seed every feed is fetched once more. A storage that holds no subscription event at all is an error for `tsuzuri collect`, because in cron a wrong path would otherwise look like a quiet day.

### 4. Read and star as events

- `POST /items/:id/state` appends item-state events through the spooled buffer and keeps updating `item_state` immediately.
- The spool is a file of JSON lines in `SPOOL_DIR`, flushed to disk before the request is answered. The row is written and the event appended in one PostgreSQL transaction, the append last: an event is recorded only for a change PostgreSQL takes, and shown only once it is recorded. When the commit itself fails, the event stays and the next change shows it. The file is named after the storage (directory, or bucket and endpoint), so that a daemon pointed at another one takes nothing there that belongs to the first. A storage that gets a new name leaves its file behind; the daemon names such files at the start, because only a person knows which storage they belong to now.
- `SPOOL_ENABLED=false` does without it and writes each change to storage before answering, for a daemon that has no lasting disk ([serverless.md](serverless.md), step 3).
- A daemon that cannot use its spool does not start. Unlike a storage that is down, that does not pass by itself, and every read would be refused one by one.
- Item-state events go into objects of their own, told apart by name. `tsuzuri collect` folds the subscriptions on every run, and would otherwise open every object with a read in it to find none.
- An object is filed under the day it is written, not the day of its events: they can have waited for storage, and a day that step 5 has compacted must not get another object.
- `item_state` no longer references `items`. An event can be about an item PostgreSQL does not have: a rebuild folds the events before it loads the items, and a load that stops at an unreadable object leaves items out until that is repaired. With the reference their state would have to be dropped, and they would come back unread. Rejected: keeping it and folding the events again after every load that had been incomplete, which reads all of them again and needs a record of what was left out.
- Cluster-scope reads (D24 in the P3 design: reading a collapsed row reads its members) are written as one event per member item, not one per cluster, and only for members that are not already read. That matches the API, which keeps an existing `read_at` on propagation (`COALESCE`), so a rebuild does not move an earlier read time. Propagated unreads are written the same way, one `unread` per member, because the API clears `read_at` on every member. Cluster membership is derived and can change on rebuild; the event must record what the user actually marked.
- Interest scoring reads `item_state` as before; its signals survive a rebuild because `item_state` does.
- Same carry-over as step 3: on the first start, if storage holds no item-state events, the daemon writes events for the existing `item_state` rows. It comes before the first flush, which would otherwise make storage look as if it had been done.
- An empty `item_state` is filled from storage at the start, before items load, so a new database shows the same reader without a `rebuild`. Until storage has answered, nothing can be marked on an empty table (503): with a single row in it, the next start could not tell that the rest is missing. If one of the item-state objects cannot be read then, items are not loaded either, as with subscriptions. Otherwise the daemon only lists `events/` at the start and does not read the item-state objects, so it does not notice a table that is behind: after restoring PostgreSQL from a dump, run `tsuzuri rebuild`.
- A request with nothing to change is refused (400). It used to answer with a row it had just made, and there is no event for that.
- `rebuild` makes `item_state` hold what the events add up to, those still in the spool included, and nothing else; marks it drops because storage has never heard of them are counted in the log. The check now drops `sources`, `item_state` and `items` together.

### 5. Compaction

- Daily job: merge yesterday's `items` files into one, merge each producer's `inbox` files for the day the same way, fold events older than a day into a state snapshot, and delete `_runs` records older than 30 days. Run records are for diagnosis; the state that matters is in `_state`, so dropping old ones loses nothing a rebuild needs.
- Compaction writes the new file before deleting the old ones, so a crash in the middle never loses rows. The merged file is a new object the loader has not seen, and it loads it again; that is harmless because loading is idempotent per row, not per object: items insert with `ON CONFLICT DO NOTHING` on the item id, and events carry a unique `event_id` and fold to the last event per key. The loaded-objects table only saves work, it is not what prevents duplicates.

### 6. Inbox for other producers

- The loader also lists `inbox/*/`. Rows are validated against the published schema; a file that fails validation is recorded as rejected with the reason and skipped, never partially loaded, and the rest of the inbox continues.
- A producer is subscribed explicitly, like a feed: `tsuzuri subscribe inbox:<producer>` goes through `POST /sources` with kind `inbox` and url `inbox:<producer>`, and appends a `subscribe` event. For kind `inbox` the request schema skips the URL check and `checkFetchTarget` (nothing is fetched); instead the producer name must match `[a-z0-9][a-z0-9-]*`, which is also what keeps it a single storage path segment. The loader loads only producers with a current subscription; files from any other producer stay in storage unloaded, and subscribing later loads everything already there. Unsubscribing stops loading new files and removes the `item_sources` rows, as for feeds. Nothing subscribes automatically, so nothing besides the viewer writes events.
- Migration adds `inbox` to the `sources.kind` CHECK constraint, and the zod enums in `packages/core` and `packages/api` gain the same value.
- Changes on the producer side are out of scope for this repository.

### 7. AI outputs in storage

Decided 2026-11-08: AI outputs are kept in storage. Enrichments (summary, tags) and embeddings are appended to `derived/enrichments/` and `derived/embeddings/<model>/`, and rebuild loads them instead of recomputing. Clustering, SimHash and interest profiles are recomputed: they are cheap and depend on settings that may have changed. Approving and rejecting a suggested tag are user decisions, not AI output. Approving one makes a tag, and is recorded as `create_tag` since tags became events (2026-12-31, tags.md). Rejecting one appends a `reject_tag` event from this step, with the same first-start carry-over of existing decisions. Those are marked in PostgreSQL until they are recorded, since storage may hold events about tags from before this kind.

Built (2027-01-02):

- PostgreSQL has an answer first, and it shows at once. What is not in storage yet is marked, and once the oldest of it has waited 45 minutes a load writes all of it, in an object or more for each kind. An answer and the tags it led to go together: an article that has the answer is not asked about again, so its tags would stay missing. An object for every answer would be thousands a month. The marks also do the carry-over: on the first start everything has waited long enough. Should PostgreSQL be lost in between, the models are asked again for less than an hour of work. `tsuzuri rebuild` writes all that waits first.
- Which tags a model attached is kept apart from what it answered (`derived/item-tags/`), by the id of the tag. The answer holds words, and after a tag was renamed a word no longer leads to it. What was suggested is counted again from the answers.
- Loading comes after the articles, since every row is about one. The newest row about the same thing counts, so the order does not matter and loading twice changes nothing. What was voided is remembered in PostgreSQL as well, for older rows that turn up after it. An object that cannot be read, or that PostgreSQL refuses, is left out, unlike an event, and named in the log at each start until it is repaired. The models are asked again for an answer or an embedding that is missing. For which tags were attached, only `tsuzuri enrich --since <when> --kind tags --force` does that.
- No model is asked while a load may still bring its answers, or a new database would pay for everything a second time while it fills. What belongs to an article that storage cannot give is waited for no longer than the load.
- Nothing is taken out of storage. `tsuzuri enrich prune` and a reindex with the model in use write a row that voids what is older; otherwise a rebuild would bring it back.
- A reindex with another model first writes what is not in storage yet, and then takes what storage has from the new one before it asks it for the rest. So going back to a model costs only what came in between. If storage stops answering halfway, the next load goes on with it.
- Measured with 20,000 articles: 3.4 KB for an embedding of 1,024 dimensions, which is written as a list of floats that DuckDB reads as it is. Writing them with 40,000 answers took 8 seconds and loading 10, from a local disk.

## Effect on existing issues

| Issue | Effect |
|---|---|
| #9 object storage for original HTML | Interface delivered by step 1; retention policy stays with #9 |
| #17 single-binary distribution | Constrains the Parquet library choice in step 1 |
| #8 Web UI | Unchanged in shape; reads PostgreSQL. Not started before step 4 so it does not have to change its write path twice |
| #30 per-user scoping | Unchanged; events carry `user_id` |
| #14 robots.txt | In the collector's fetcher, for every kind of subscription but feeds |
| #11, #12, #13 source layers | Run inside the collector. Whether layer 2 (TypeScript plugins) is kept is decided when it is implemented, after counting how much of it other producers writing to the inbox already cover |

## Glossary changes

- collector: the part that fetches subscriptions and appends to storage. Never touches PostgreSQL. `packages/store` consumer, `tsuzuri collect`.
- store of record: object storage. "The store" unqualified means this, not PostgreSQL.
- derived store: PostgreSQL. Everything in it can be rebuilt by `tsuzuri rebuild`.
- loader: the worker that copies storage objects into the derived store.
- inbox: the storage prefix other producers append items to.
- event: one appended user action (subscription or item state). Not a log line.
- label: a name a person files a subscription under. Not a tag, which is on articles.

## Unverified

Checked before or during step 1, not assumed:

- DuckDB reads R2 through a `TYPE s3` secret with a custom endpoint and `s3://` URLs. Another project found `TYPE r2` secrets apply only to `r2://` URLs; whether the generic S3 form works against R2 is not measured.
- `hyparquet-writer` inside `bun build --compile` output on darwin and on arm64 (only linux-x64 was measured).
- Listing cost: R2 counts `ListObjects` as a Class A operation. The loader lists after each flush, at most every five minutes, and only the date partitions from the last one it loaded onward (`startAfter`), so the cost does not grow with history: about 8,600 lists a month for `items/`, and the same per subscribed producer for `inbox/`. The loader does not list `events/` in normal operation (the daemon already wrote each action to PostgreSQL); only rebuild and the daily compaction read it, and compaction reads at most one day of event files, up to 1,440 at a once-a-minute flush. Under the free tier of one million, but an estimate, not a measurement.

## Open decisions

Settled outside this document; recorded here when answered.

- AI outputs in storage: decided 2026-11-08. Enrichments and embeddings are written to storage, because re-running a chat model over every item on each rebuild is not practical. Rejected: recomputing on rebuild, which keeps storage to fetched items and user actions but makes a rebuild cost a full model pass.
- Storage layout names: decided 2026-11-08, the prefixes in the table above. Rejected: a `curated/<collector>/<table>/dt=` layout, which only adds a level for a second collector that does not exist.
- Configuration names: decided 2026-11-08, as written in step 1. Rejected: no default anywhere, which avoids the cron failure but makes the first run fail for everyone.
- Existing data: answered 2026-11-08, no running instance holds data worth keeping. No export tool is built.
