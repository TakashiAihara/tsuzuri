# Running without a server

Status: approved 2026-12-31. Steps 1 to 5 are built. Step 6 has its script and [guide](../cloud-run.md), and waits for the accounts.

## Summary

- The reader runs on Cloudflare R2 (the store of record), Neon (PostgreSQL) and Google Cloud Run (the daemon's code), all inside their free tiers, and nothing has to be kept up at home.
- No feature is given up for it, with one exception: feeds and models that only a home network can reach.
- PostgreSQL stays, so nearly all of the SQL does. What is rebuilt is full-text search, the way reads and stars are recorded, and the background loops.
- Running everything on one machine as before stays supported, with the same code. It gets easier, because any PostgreSQL with pgvector will do.
- Six steps, each leaving `main` working on a server as it does today. The server is turned off last.

## Why this shape

The wish was to stop running a server without losing features, for less than the 1,000 yen a month that the hosted reader it replaces costs.

| Shape | Per month | Why not |
|---|---|---|
| **R2 + Neon + Cloud Run** | 0; about 3.40 USD once the database passes 1 GB | Chosen |
| R2 + Supabase + Cloud Run | 0, then 25 USD | Has PGroonga, and the test suite passes on its image. But 500 MB is full at about 30,000 articles, and the next plan is the 25 USD one |
| R2 + PlanetScale + Cloud Run | 5 USD | No free tier. The next candidate if Neon stops fitting |
| R2 + Neon + Cloudflare Containers | about 6.70 USD | Needs a paid plan and a container that is always up |
| R2 + D1 + Vectorize + Workers | 5 USD | All SQL and most of the daemon rewritten. Workers have no child processes, which rules that can hang need, and 10 ms of CPU on the free plan |

Prices were read on the providers' own pages between October and December 2026.

## Target shape

```mermaid
flowchart LR
  SCH[Cloud Scheduler<br/>hourly] --> JOB
  subgraph run [Cloud Run]
    JOB[job<br/>collect, load, enrich]
    SVC[service<br/>API and Web UI]
  end
  JOB -->|append| R2[(R2<br/>store of record)]
  SVC -->|reads and stars| R2
  R2 -->|load| JOB
  JOB --> PG[(Neon<br/>derived store)]
  SVC --> PG
  YOU[browser, CLI, MCP] -->|sign-in in front| SVC
```

The daemon is one process that both writes (the loops) and answers. Apart, each can stop when it has nothing to do: the job ends, the service scales to zero, and Neon suspends after five minutes without a query.

Cloud Run goes in the region of the database. A page costs several queries and one trip to the reader, so the short distance belongs between the first two. Both are in Oregon. Neon has no region in Japan, and the closest one, Singapore, is where Cloud Run charges its higher price. The free gigabyte of traffic a month also counts only from North America.

## What an article takes

Measured 2026-12-31 through `applyItemObject`, on text cut to the shape of seven public feeds. All seven sent summaries only.

| Bytes per article | Summary only (225 characters) | Full text (1,850 characters) |
|---|---|---|
| Row in `items` | 2,270 | 8,000 |
| `item_sources` | 340 | 350 |
| PGroonga index | 2,050, and 155 MB before the first article | about 12,000 |
| Index of grams | 650 | 2,960 |
| Embedding, 1,024 dimensions, `vector` with HNSW | 13,960 | 13,960 |
| Embedding, 1,024 dimensions, `halfvec` without index | 2,970 | 2,970 |

With 85% summaries and 15% full text (an assumption), 1 GB holds about 120,000 articles: over a year at 300 a day. AI summaries are not counted.

Two things follow. The embeddings are the largest part, not the article HTML, so moving the HTML to storage is not worth a second request for every article opened. And articles are not dropped from the database when it fills up, since they would vanish from search; 0.35 USD per GB and month is the better deal.

## Features

| Feature | |
|---|---|
| Fetching, subscriptions, labels, OPML, lists, Web UI | As it is |
| Rules read in a process of their own (XPath) | As it is; a container has processes |
| Clustering, interest scoring | As it is |
| Summaries, tags | As it is; which model is a setting |
| Full-text search | Rebuilt in step 1. Finds the same articles |
| Semantic search | Half precision, exact instead of approximate |
| Reads and stars | Rebuilt in step 3 |
| Subscriptions to a command's output (planned) | Only commands that are in the image |
| CLI, MCP | An address and a credential to configure |
| Feeds and models on a home network | Not reachable from the cloud |

Two things feel different: the first page after a while waits for Cloud Run and Neon to wake, and sites see a cloud provider's address, which some may turn away.

## Steps

### 1. Search and embeddings on a stock PostgreSQL

Neon does not offer PGroonga, and most managed PostgreSQL does not either.

- Full-text search moves to a GIN index of grams, built by SQL functions in a migration: words whole, everything else in pairs of neighbouring characters. The index names candidates; whether an article matches, and its score, comes from counting the term in its text.
- The rules follow what PGroonga did: NFKC and lower case, words match whole, the last word of a term may go on only when nothing has the whole one, terms joined with OR, score divided by the square root of the length.
- It takes about a third of the room, and ranking no longer depends on the plan. `pgroonga_score()` was 0 for rows that came by any other way than its index.
- What it costs is time on broad queries, because every candidate's text is read: 0.03 ms for a summary and 0.3 ms for a full article.
- Embeddings become `halfvec` and lose the HNSW index.

### 2. AI outputs in storage

Step 7 of [the Parquet store](parquet-store-migration.md). Before, summaries, tags and embeddings lived only in PostgreSQL, and moving to another database would have lost them. Now a new database gets them from storage, and `tsuzuri rebuild` on the old one writes what is still waiting there.

### 3. Reads and stars without a local disk

A container's disk does not outlive it, so the spool cannot hold what has been answered for. A setting makes the daemon write the event to storage before it answers. That is the round trip and the small object per click that step 4 of the Parquet store rejected for a daemon with a disk; the spool stays the default for those. The small objects make its step 5, compaction, worth having.

### 4. The loops as a command that ends

`round.ts` does one round: collect what is due, load, embed, cluster, score, enrich, within a time limit. It is made of the same parts as the daemon, and `LOOPS_ENABLED=false` keeps the daemon from doing any of it by itself.

There are now two processes where the code counted on one. Advisory locks in PostgreSQL stand in for that. Each is held by a transaction that does nothing else, so losing the connection is noticed at once:

- One round at a time.
- One collector at a time. The service still fetches when it is asked to (`tsuzuri fetch`), with a collector made for that run, because one that lives on would trust a fetch state that a round has changed since.
- The subscription list is read and written to `sources` by one process at a time. Otherwise a round that read the list just before a subscription was added would take it out of `sources` again.
- One loader at a time.
- One embedding pass, one rebuild of the interest profile and one enrichment run at a time. Otherwise the same articles would be sent to the same models twice, and two runs would each spend what is left of the hour.
- One process at a time writes what the models made to storage, or discards it there.
- Migrations, and the first creation of the embedding table.

Reads and stars stay with the service alone. A round that restored them on a new database could overwrite one that is being made just then.

A feed falls due an hour after it was fetched, give or take a tenth, and rounds are an hour apart. A round therefore also fetches what falls due in the first half hour after it. Without that, a third of the feeds missed every round. `ENRICH_MAX_ITEMS_PER_HOUR` stays what it says: after a round that used it up, the next one may find little left.

The service keeps the subscription list in memory as the only one that changes it, so there is at most one instance of the service.

### 5. Image and sign-in

One image (`Dockerfile`) runs both the service and the round. It needs no disk and no root. CI builds it and runs one round and the daemon in it.

Who may come in is decided in front of the service (Cloud Run's Identity-Aware Proxy), since the daemon has no accounts. A browser signs in there. The CLI and the MCP server send a token that a command of the user's prints (`TSUZURI_TOKEN_COMMAND`), because what guards a cloud service gives out tokens that last an hour.

The image is not published anywhere: Cloud Build makes it from the source.

### 6. Switch over

`scripts/cloud-run.sh` sets everything up and installs updates, and [the guide](../cloud-run.md) says what it needs. It is a shell script so that it also runs in Google's Cloud Shell, with nothing installed.

The old daemon is stopped before the first round, which fills Neon from R2. What `tsuzuri doctor` counts and what a few searches find is compared with the old installation. Fetching runs on one side only at any time. Going back is starting the old daemon again: the record is in the same bucket.

Three things would have failed on the real services and were found by imitating them:

- The connection string Neon hands out has `channel_binding=require`, which postgres.js sends to the server as a setting, and the server refuses it. tsuzuri takes it out and checks the server's certificate instead.
- Cloud Run stops the process between requests, and Neon closes its connections when it goes to sleep after five minutes. With the process stopped and its connections closed, the first request after that failed every time. The daemon now waits 50 ms after a quiet minute, which is enough to notice.
- Bun hangs up on a request after 10 seconds without a byte. A rebuild answers when it is done, so its caller saw an error while it went on, and on Cloud Run it would then have stood still. The limit is off now.

## Decisions

| # | Question | Decision |
|---|---|---|
| D1 | Shape | R2, Neon, Cloud Run |
| D2 | Full-text search | Grams in PostgreSQL's own GIN index, PGroonga dropped. Rejected: Neon's tokenizer extension, which would tie the project to one provider |
| D3 | Where models run | Embeddings on Workers AI, which has the bge-m3 in use today. Summaries after comparing their quality |
| D4 | Running it all on one machine | Stays supported by the same code |
| D5 | How often new articles arrive | Hourly, which is the default interval of a feed today |
| D6 | When 1 GB is full | Pay Neon by use |

## Not yet known

- How the real Neon, Cloud Run and Workers AI behave. Everything measured here ran in containers with their versions or limits.
- How long one round takes on the real 188 subscriptions. With 188 made-up feeds that answer within 1.7 seconds, one vCPU and 512 MB, a round took 61 seconds: 10 to fetch, and most of the rest to cluster 5,640 new articles at once. It used 85 MB. The free tier has room for about five minutes every hour.
- How many articles a day arrive.
