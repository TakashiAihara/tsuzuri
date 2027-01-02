# Parquet schema

The files tsuzuri keeps in its store of record, and the contract for other producers that write into it. The design behind them is `docs/design/parquet-store-migration.md`.

## Storage keys

Every key is `/`-separated segments. Each segment matches `^[A-Za-z0-9_=-][A-Za-z0-9._=-]*$` and is at most 200 characters: ASCII only, no empty segment, no leading dot. Keys outside this rule are refused when written and skipped when listed.

| Prefix | Content | Written by |
|---|---|---|
| `items/dt=YYYY-MM-DD/<runId>.parquet` | Items fetched by the collector, one file per flush | collector |
| `inbox/<producer>/dt=YYYY-MM-DD/<id>.parquet` | Items in the schema below from another producer (not read yet: step 6 of the design) | other producers |
| `events/dt=YYYY-MM-DD/<batchId>.parquet` | What a person did, in the event schema below, one file per change or import of subscriptions | daemon |
| `events/dt=YYYY-MM-DD/<batchId>-item-state.parquet` | The same schema, for what was read, starred and skipped, one file for all marks of a minute | daemon |
| `events/dt=YYYY-MM-DD/<batchId>-tags.parquet` | The same schema, for tags, one file for all changes of a minute | daemon |
| `derived/enrichments/dt=YYYY-MM-DD/<stamp>.parquet` | What a chat model answered about items | daemon |
| `derived/item-tags/dt=YYYY-MM-DD/<stamp>.parquet` | Which tags a model attached to items | daemon |
| `derived/embeddings/<model>/dt=YYYY-MM-DD/<stamp>.parquet` | Embeddings of items from one model | daemon |
| `_runs/<runId>.json` | One JSON record per collector flush: `runId`, `startedAt`, `finishedAt`, `items` (rows written) and per subscription `id`, `status` (`fetched` / `unchanged` / `failed`), `seen`, `written`, `error`. For diagnosis; nothing reads it back | collector |
| `_state/collector.json` | The collector's per-subscription fetch state. Internal to the collector, not a contract | collector |

- `dt` is the UTC day the file was written, not the day of the items in it.
- `runId` is `YYYYMMDDTHHMMSSZ-<8 hex>` in UTC, so run ids sort by write time.
- `batchId` has the form of a `runId`.
- `<stamp>` is a `runId` to the millisecond: `YYYYMMDDTHHMMSSmmmZ-<8 hex>`.
- `<model>` is the model's name with what a key cannot hold replaced, its dimensions and eight hex digits that stand for provider, model and dimensions. Embeddings under one can be compared with each other and with no others.
- Inbox producers name their files so that they sort by write time too.

## Items

`schema_version` 1. Readers match columns by name; the order below is the order tsuzuri writes. Every column is written as OPTIONAL; "Required" means a producer must not leave it null. The loader refuses such a row on its own and applies the rest of the file. It also refuses a row whose `id` is not the SHA-256 of its `canonical_url`, whose `url` or `canonical_url` is empty, whose timestamps fall outside the years 1 to 9999, or whose loaded text columns (every text column except `raw`) contain U+0000 (`image_url` aside) or, for the optional ones, a value of another type. `raw` is not loaded and is not checked. `image_url` is stored as the URL it parses to, in which a U+0000 is escaped, so an item is not lost for its picture.

| Column | Parquet type | Required | Meaning |
|---|---|---|---|
| `id` | BYTE_ARRAY (UTF8) | yes | SHA-256 of the canonical URL, lowercase hex. Identity of the item |
| `url` | BYTE_ARRAY (UTF8) | yes | The item's URL as published, resolved against the feed URL |
| `canonical_url` | BYTE_ARRAY (UTF8) | yes | The URL after normalisation (the input to `id`) |
| `title` | BYTE_ARRAY (UTF8) | no | |
| `author` | BYTE_ARRAY (UTF8) | no | |
| `guid` | BYTE_ARRAY (UTF8) | no | Publisher-supplied id. Recorded only; identity comes from the URL |
| `published_at` | INT64 (TIMESTAMP_MILLIS, UTC) | yes | Publication time; fetch time when the source gave no usable date |
| `published_at_estimated` | BOOLEAN | yes | True when `published_at` is the fetch time |
| `content_html` | BYTE_ARRAY (UTF8) | no | Article body as HTML |
| `summary` | BYTE_ARRAY (UTF8) | no | The source's short description with whitespace collapsed (as are `title` and `author`). May repeat the body |
| `fetched_at` | INT64 (TIMESTAMP_MILLIS, UTC) | yes | When the item was fetched |
| `source_id` | BYTE_ARRAY (UTF8) | yes, in `items/` | The subscription that delivered it. Inbox producers cannot know it and may leave it null; for inbox files the subscription comes from the producer path (step 6) |
| `schema_version` | INT32 | yes | `1` |
| `raw` | BYTE_ARRAY (UTF8) | no | The item as the source produced it before normalisation, as JSON text (for a feed: `url`, `title`, `author`, `guid`, `publishedAtRaw`, `contentHtml`, `summary`, `imageUrl`). When the subscription has a rule, what the rule was applied to: these fields as the feed had them, `{"html": …}` for an element of a page, or the value itself for an API |
| `image_url` | BYTE_ARRAY (UTF8) | no | The picture that stands for the item in a list, as an absolute http or https URL. Added after the first files were written; a file without the column reads as null, and so does anything that is not such a URL |

- tsuzuri writes SNAPPY-compressed files. It reads SNAPPY, ZSTD, GZIP, BROTLI and LZ4 files and uncompressed ones.
- The same `id` may appear in several files. When the copies differ, the first one the loader applies wins: files apply in key order, and within a file the row with the earliest `fetched_at` comes first, ties keeping the row position. A file that cannot be read or applied stops the loader there, so a later key never applies before an earlier one in the same run.
- Key order follows write order only to the second: two flushes within the same second sort by their random suffix, not by time. It also breaks when a clock steps back or a second producer writes into `items/`: a key that sorts before files already applied is applied after them and loses.

## Events

`schema_version` 1. Only the daemon writes events, one daemon per storage; the table is published so that it can be read. One table holds every kind. The kinds written today are `subscribe`, `update_subscription` and `unsubscribe`, about a subscription, `read`, `unread`, `star`, `unstar`, `skip` and `unskip`, about an item, and `create_tag`, `update_tag`, `delete_tag`, `tag`, `untag`, `clear_tag` and `reject_tag`, about a tag.

A file whose name ends in `-item-state.parquet` holds events about items and nothing else, and they are in no other file. The same goes for events about tags and `-tags.parquet`. A reader that wants only one of the three need not open the others' files.

| Column | Parquet type | Meaning |
|---|---|---|
| `event_id` | BYTE_ARRAY (UTF8) | Unique id. Breaks ties between events with the same `at` |
| `kind` | BYTE_ARRAY (UTF8) | What was done |
| `user_id` | BYTE_ARRAY (UTF8) | Who did it |
| `at` | INT64 (TIMESTAMP_MILLIS, UTC) | When. Later than every event recorded before it about the same subscription or item, or the same tag, tag on an item or rejected word |
| `item_id` | BYTE_ARRAY (UTF8) | The item, for events about one, and for `tag`, `untag` and `clear_tag`. The same id as `id` in `items/` |
| `source_id` | BYTE_ARRAY (UTF8) | The subscription, for events about one. The same id as `source_id` in `items/` |
| `tag` | BYTE_ARRAY (UTF8) | The tag's id, for events about one: a UUID, given when it is made and never changed. Null for `reject_tag`, which is about a word |
| `payload` | BYTE_ARRAY (UTF8) | JSON text; see below. Null for `unsubscribe` and for events about an item alone, a glance aside |
| `schema_version` | INT32 | `1` |

`payload` of `subscribe` and `update_subscription` is the whole subscription after the change:

| Field | Type | Meaning |
|---|---|---|
| `url` | string | What is subscribed to |
| `kind` | string | Which implementation fetches it: `feed`, `external`, `rule`, `plugin` |
| `config` | object | That implementation's settings; for `feed` and `rule` the rule in `docs/rules.md`. `{}` for a feed without one |
| `title` | string or null | |
| `site_url` | string or null | |
| `fetch_interval_seconds` | integer | |
| `disabled` | boolean | The person turned it off: not fetched, items kept |
| `labels` | array of strings | The labels it is filed under, each once, sorted by code unit |
| `created_at` | string | ISO 8601, UTC. When it was subscribed to |

`payload` of a `read` is `{"glanced": true}` when nobody opened the article and its picture was only on the screen. Otherwise it is null. Added 2027-01-02; the article is read either way, and a reader that does not look at the payload misses nothing else.

`payload` of the events about a tag:

| Field | Type | In | Meaning |
|---|---|---|---|
| `op` | string | all seven | What was done in one go has the same one, however many events it took |
| `name` | string | `create_tag`, `update_tag` | As it was typed |
| `by_model` | boolean | `create_tag`, `update_tag` | Whether a model may attach it |
| `created_at` | string | `create_tag`, `update_tag` | ISO 8601, UTC. When it was made first |
| `merged_into` | string or null | `delete_tag` | The id of the tag that took its place, for one that was merged |
| `word` | string | `reject_tag` | What a model had suggested as a tag, in the form that makes two names the same: NFKC, lower case, hyphens for spaces |

- The current list is the last event per `source_id`, by `at` and then `event_id`, without the ones whose last event is `unsubscribe`. Should two of the rest have the same `user_id` and `url`, the one with the latest `created_at` counts, then the one with the larger `source_id`.
- An item has three marks: read, starred and skipped. Each is decided by the last event of its own pair (`read`/`unread`, `star`/`unstar`, `skip`/`unskip`), by `at` and then `event_id`; when it is set, that event's `at` is when. Reading one article of a story writes one `read` for each article it marks.
- A tag is what the last of `create_tag`, `update_tag` and `delete_tag` with its id says, by `at` and then `event_id`. `create_tag` also brings back one that was deleted, under the id it had.
- Whether a person put a tag on an item is decided by the last of `tag`, `untag` and `clear_tag` with both ids. `untag` says that the item does not carry it, whatever a model says. `clear_tag` says nothing either way, as if nobody had decided. A merge is one `tag`, with the id of the other tag, for each item that carried the one that is deleted, so a reader need not follow `merged_into`.
- A word in a `reject_tag` is not to be suggested again. It says nothing about a tag of that name.
- The same event may be in two files, with the same `event_id` and `at`, for example when a write that was reported as failed had arrived. It counts once.
- An event may be about an item that is in no file of `items/`.
- A file or an event that does not follow this schema stops the reader. None is skipped.

## What the models made

`schema_version` 1. Written by the daemon and its rounds, and published so that it can be read. Unlike the events this is no record of what anybody did: what is missing can be made again. It is up to an hour behind.

`derived/enrichments/`:

| Column | Parquet type | Meaning |
|---|---|---|
| `item_id` | BYTE_ARRAY (UTF8) | The item. Null in a row that discards |
| `kind` | BYTE_ARRAY (UTF8) | `summary` or `tags`. Null in a row that discards |
| `model` | BYTE_ARRAY (UTF8) | The chat model |
| `prompt_version` | BYTE_ARRAY (UTF8) | The prompt it was asked with |
| `content` | BYTE_ARRAY (UTF8) | JSON text: `{"summary": "…"}`, or `{"tags": […], "candidates": […]}` with the words of tags it chose and of those it suggested. Null in a row that discards |
| `created_at` | INT64 (TIMESTAMP_MILLIS, UTC) | When it answered |
| `schema_version` | INT32 | `1` |

`derived/item-tags/`:

| Column | Parquet type | Meaning |
|---|---|---|
| `item_id` | BYTE_ARRAY (UTF8) | The item |
| `tag` | BYTE_ARRAY (UTF8) | The tag's id, as in the events |
| `created_at` | INT64 (TIMESTAMP_MILLIS, UTC) | When it was attached |
| `schema_version` | INT32 | `1` |

`derived/embeddings/<model>/`:

| Column | Parquet type | Meaning |
|---|---|---|
| `item_id` | BYTE_ARRAY (UTF8) | The item. Null in a row that discards |
| `provider` | BYTE_ARRAY (UTF8) | |
| `model` | BYTE_ARRAY (UTF8) | |
| `embedding` | LIST of FLOAT | The values fit half precision. Null in a row that discards |
| `created_at` | INT64 (TIMESTAMP_MILLIS, UTC) | When it was made |
| `schema_version` | INT32 | `1` |

- Of several rows with the same item, kind, model and prompt version, or the same item under one `<model>`, the one with the latest `created_at` counts.
- A row without an item discards: every row from the same model and prompt version, or under the same `<model>`, with a `created_at` no later than its own does not count any more.
- A tag attached by a model is on the item only if no decision in the events says otherwise, and if the tag is there.
- A kind that is not listed here is to be passed over.
