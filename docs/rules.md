# Rules

A rule says how a subscription turns what it fetches into articles. A feed needs none. A rule for a feed changes how some of its fields are filled.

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

## When a rule stops fitting

A subscription whose rule finds no `url`, no `title` or no readable `publishedAt` in **any** entry, although the rule names that field, counts as failed. Nothing from that fetch is stored, the reason is its `lastError`, and it is tried again. Missing in some entries is fine.

After a rule is changed, the subscription is fetched at the next look, without waiting for its interval.
