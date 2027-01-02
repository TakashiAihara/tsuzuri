# Rules

A rule says how a subscription turns what it fetches into articles. A feed needs none. A rule for a feed changes how some of its fields are filled, and a rule for a page says where the articles on it are.

Rules are written in YAML, one subscription to a file:

```yaml
url: https://example.com/feed.xml
title: Example            # optional, as are the labels
labels: [tech]
fields:
  title:
    replace:
      - { pattern: "^PR: ", with: "" }
  image: media:thumbnail/@url
```

```bash
tsuzuri feed preview --rule example.yaml    # fetch once and show the articles; nothing is stored
tsuzuri feed add --rule example.yaml        # subscribe
tsuzuri feed rule <id>                      # print the rule of a subscription
tsuzuri feed rule <id> example.yaml         # replace it
tsuzuri feed rule <id> --clear              # take it away
```

The file is only how a rule is written down. `add` records the rule with the subscription in the storage, so a rebuild and `tsuzuri collect` on another host have it, and changing the file later changes nothing until you give it back with `feed rule`.

**Preview before you subscribe.** An article is stored once and keeps the content it had first. A better rule is used from the next fetch on, but articles that are already stored stay as they are.

## Pages and APIs

What is not a feed needs `rows`, which says what of it is one article, and `fields`, where at least `url` has to be filled:

```yaml
url: https://example.com/news/
title: Example News
rows:
  type: xpath
  each: //ul[@id='news']/li
fields:
  url: .//a
  title: .//h2
  image: .//img
  publishedAt: { from: .//time, timezone: Asia/Tokyo }
  content: .//div[@class='body']
```

An API that answers in JSON works the same way:

```yaml
url: https://api.example.com/v1/posts
title: Example posts
fetch:
  query: { per_page: "20" }
rows:
  type: json
  each: data.posts[*]
fields:
  url: { template: "https://example.com/posts/{id}" }
  title: title
  image: ["images[0].url", thumbnail]
  publishedAt: created_at
```

So does a file in a bucket, [see below](#files-in-a-bucket), and a table in Parquet, wherever it is:

```yaml
url: https://example.com/exports/posts.parquet
title: Example posts
rows:
  type: parquet
fields:
  url: link
  title: title
  publishedAt: { from: published_on, timezone: Asia/Tokyo }
```

| Setting | Meaning |
| --- | --- |
| `rows.type` | `xpath` for a page, `json` for an API, `parquet` for a table |
| `rows.each` | Selects each article: the element around it, or the object with it. A table has no such setting, because each of its rows is an article |
| `rows.allowEmpty` | `true` if there may be no articles. Otherwise finding none counts as a failure, because it is also what a redesigned page looks like |

- A page is read as a browser reads it, so a path copied from its developer tools fits. What scripts add later is not there.
- An API is asked with GET, once. There is no going on to a second page; ask for as many articles as are new between two fetches.
- One address can be subscribed to several times with different rules by adding a `#name` of your own to the URL.
- If the articles have no page of their own, make the URLs differ in a way the site does not mind: `url: { template: "https://example.com/changelog?v={h2}" }`.

## Fetching

`fetch` says how, and is optional. A rule for a feed can have it as well, except for `robots`.

| Setting | Meaning |
| --- | --- |
| `fetch.headers` | Request headers to add |
| `fetch.query` | Parameters to add to the URL |
| `fetch.robots` | `ignore` to fetch although the site's robots.txt asks crawlers not to. Your decision for this one subscription; it is kept to otherwise. Feeds are fetched without asking |

### Files in a bucket

`type: s3` reads from Cloudflare R2, Amazon S3 and whatever else speaks the S3 protocol:

```yaml
url: https://0123456789abcdef.r2.cloudflarestorage.com/my-bucket/posts/*.parquet
title: Posts from my bucket
fetch:
  type: s3
  accessKeyId: 89abcdef01234567
  secretAccessKey: "${MY_BUCKET}"
rows:
  type: parquet
fields:
  url: { template: "https://example.com/posts/{id}" }
  title: title
  image: images[0].url
  publishedAt: created_at
```

The URL is `https://<endpoint>/<bucket>/<key>`, and the endpoint of Amazon is the one of the region, such as `https://s3.ap-northeast-1.amazonaws.com`. The secret access key is [named, not written](#keys-and-passwords): this rule needs `FETCH_SECRET_MY_BUCKET` and, in `FETCH_SECRET_MY_BUCKET_ORIGIN`, the endpoint. Whoever can add a subscription can read with that key whatever it opens, so make one that can only read, and only this bucket.

| Setting | Meaning |
| --- | --- |
| `fetch.accessKeyId`, `fetch.secretAccessKey` | The key to ask with. Leave both out for a bucket that anyone may read |
| `fetch.region` | `auto` if left out, which R2 wants. Amazon wants the region of the bucket |
| `fetch.newest` | With a `*` in the URL: how many of the files it fits are read, the last changed first. 10 if left out, 100 at most |

- A `*` in the key stands for any characters, also for `/`. `posts/*` is all that is in the folder, at any depth, and `posts/dt=2027-*.json` the JSON files of a year. A `*` that is part of a name is written `%2A`.
- The files read together are one list of articles, so `newest` has to be at least as many as are written between two fetches. They are only downloaded when one of them is another than the last time.
- It works for JSON (`rows.type: json`) the same way, with `rows.each` as the path in each file: `[*]` if the file is a list.
- Addresses in a file have to be whole. A relative one is relative to nothing.
- A bucket on your own network needs `FETCH_ALLOW_PRIVATE_TARGETS=true`.

### Keys and passwords

A rule is recorded in the storage and shown by the API, so it is no place for a key. Name it instead:

```yaml
fetch:
  headers: { Authorization: "Bearer ${NEWS}" }
```

and set two environment variables where the fetching is done, which is the daemon, or `tsuzuri collect` if that does it:

```bash
FETCH_SECRET_NEWS=...                                # the value
FETCH_SECRET_NEWS_ORIGIN=https://api.example.com     # the only site it is sent to
```

- The second one is required. Whoever can add a subscription, an agent for example, could otherwise write a rule that sends your key to a server of their own.
- A redirect to another site does not take the key along: one in a header is left out, and one in the address is not followed there.
- Where the answer repeats the key, `***` is stored and shown in its place.
- A Parquet file cannot be asked for over plain HTTP with a key, because a key could not be taken out of it. In a bucket it can, where the key itself is never sent.
- For HTTP Basic, the value is the encoded `user:password`: `Authorization: "Basic ${NEWS}"`.
- A header or parameter whose name says it carries a credential is refused with anything but a name in it. A key you write into `url` yourself is not noticed, and is recorded.

## Fields

| Field | Meaning |
| --- | --- |
| `url` | Where the article is, and what tells it apart from others. The part after `#` does not count |
| `title` | |
| `author` | |
| `publishedAt` | When it was published |
| `image` | The picture that stands for it in a list |
| `summary` | Short text, without markup |
| `content` | The body, as HTML |

A field is filled in one of three ways:

| Setting | Meaning |
| --- | --- |
| `from` | A selector for where the value is, or a list of them. The first that finds something counts |
| `template` | The value written out around selectors in braces: `https://example.com/works/{id}`. Nothing if one of them finds nothing. `{{` and `}}` are the braces themselves. Without selectors it is a fixed value. In `url` and `image` a value is escaped where it would break the address, and a selector gives the text of what it finds; for the address of a link write `{a/@href}` |
| neither | Only for a feed: the value the feed gives the field |

And then changed, if the rule says so:

| Setting | Meaning |
| --- | --- |
| `replace` | A list of `{ pattern, with }`, applied in order to every match. `pattern` is a JavaScript regular expression, and `with` can use `$1` |
| `timezone` | Only for `publishedAt`: the zone of dates that do not say which they are in, such as `Asia/Tokyo`. UTC if left out |

`title: media:title` is short for `title: { from: media:title }`, and a list works the same way.

White space is collapsed before `replace` runs, except in `content`.

Dates are understood in the usual feed formats, as `2026-12-31`, `2026/12/31（木） 10:00`, `2026.12.31`, `2026年12月31日 10時00分`, `Dec 31, 2026`, `3分前` and `2 hours ago`, and as seconds or milliseconds since 1970. One that does not say its year is not taken for a date. Rewrite anything else with `replace`.

## Selectors for a feed

XPath 1.0 without `lang()`, asked of one entry at a time:

| Selector | Finds |
| --- | --- |
| `media:title` | An element, written as it is in the feed |
| `media:thumbnail/@url` | An attribute |
| `category[2]` | The second of several |
| `category[@domain='tag']` | The one with that attribute |
| `author/name` | An element inside another |

Prefixes need no declaration. Entries of a JSON Feed are asked the same way, with keys as elements: `attachments[1]/url`.

## Selectors for a page

XPath 1.0, asked of one row at a time. Names match in any case.

| Selector | Finds |
| --- | --- |
| `.//h2` | The first `h2` in the row |
| `.//a/@href` | An attribute |
| `.//span[contains(@class, 'date')]` | An element by a class it has |
| `normalize-space(.//p[2])` | A value computed from the row |

- `//h2` would look on the whole page and give every article the same title, so it is refused. If you do mean the page, write `(//h2)[1]`.
- For `url`, selecting a link is enough: its `href` is taken. Of anything else the text counts, if it is an address. For `image`, selecting an `img`, or anything around one, takes the picture it shows, also when a script would load it later (`data-src` and the like). For `publishedAt`, a `time` gives its `datetime` attribute if it has one.
- `content` takes everything the selector finds, as HTML, with addresses made absolute and without scripts and styles. It is not sanitised.

## Selectors for an API

Paths, asked of one row at a time. They are the part of JSONPath that finds a value:

| Selector | Finds |
| --- | --- |
| `title` | A value by its name |
| `author.name` | A value inside another |
| `images[0].url` | In the first of a list; `[-1]` is the last |
| `images[*].url` | In all of a list. A field takes the first that has something |
| `['og:title']` | A name with characters of its own |

- `rows.each` starts at the top of the answer: `data.posts[*]`, or `[*]` if the answer is the list itself.
- `$.title` would look at the top for every article, so it is refused in a field.
- `summary` loses its markup, as in a feed. Ids keep all their digits.

## Selectors for a table

The same paths, where the first name is a column: `title`, `author.name` in a column of structs, `images[0].url` in one of lists, `['published at']` for a name with a space. A column of JSON can be looked into as well.

- A date, and a time that is stored without a zone, is in the `timezone` of the rule. DuckDB's `TIMESTAMP` and what pandas writes for a time without a zone are such times.
- Up to 10,000 rows and 50 MB are read at once. A larger table is for querying; write what you want to read of it to a file of its own.

## When a rule stops fitting

A subscription whose rule finds no rows counts as failed, unless `allowEmpty` says otherwise. So does one whose rule finds no `url`, no `title` or no readable `publishedAt` in **any** row or entry, although the rule names that field. Nothing from that fetch is stored, the reason is its `lastError`, and it is tried again. Missing in some entries is fine. A table says which columns it has, so there a field of any kind fails when its column is in none of the files, a column inside another as well.

Reading what was fetched has ten seconds, in a process of its own. A rule that is not through by then, usually for a regular expression that tries too many ways, fails as well and holds up nothing else.

After a rule is changed, the subscription is fetched at the next look, without waiting for its interval.
