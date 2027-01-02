# Tags on articles

Status: built. How the web UI does it is in [web-ui.md](web-ui.md).

## Summary

- A person puts tags on articles, reads by tag, and edits the tags of past articles in one go: all of a list or of a search, not only what is on the screen.
- What a person does is recorded as events in storage, like reads and stars, and the tables in PostgreSQL are the fold of them. Nothing here depends on the database being PostgreSQL.
- A tag has an id. Giving another name to a tag that five thousand articles carry is one event.
- Everything done in one go is one operation, and can be taken back as one.

## What a tag is

| Thing | What it is | Where |
| --- | --- | --- |
| Tag | An id, a name, and whether a model may attach it | events, table `tags` |
| Decision | A person's word on one tag and one article: on, or off | events, table `tag_decisions` |
| Attachment | A model attached a tag it may use | table `item_tags` |
| Suggestion | A word a model proposed and nobody has taken up | table `tag_vocabulary` |
| Rejection | A person's word that a suggestion is not wanted as a tag | events, table `tag_rejections` |

An article carries a tag when the person said so, or when a model attached it and the person has said nothing. So a tag taken off an article stays off, however often a model says it again.

A label is something else: a value a subscription carries, with no id (parquet-store-migration.md, step 3). A label changes on one subscription at a time, and there are few of those.

## Events

`create_tag`, `update_tag`, `delete_tag`, `tag`, `untag`, `clear_tag` and `reject_tag`, in files whose names end in `-tags.parquet`. The columns and payloads are in `docs/parquet-schema.md`.

- Every one carries `op`, the operation it was part of.
- `create_tag` and `update_tag` carry the whole tag as it is afterwards, so the last one is all there is to know.
- Merging A into B is a `tag` event for B on every article that carries A, and then `delete_tag` of A naming B. Where the person had taken A off, `untag` says the same of B, unless the article carries it. It is not a rule that A stands for B. With such a rule, taking B off an article later would bring back what had been decided about A.
- `clear_tag` leaves an article without a decision. Only undoing writes it: taking a tag off is a decision too.
- `reject_tag` is about a word and not about a tag, so it carries the word and no id. Nothing takes it back: a tag of that name can still be made, and goes before it.

## Undoing

A row in `tags` and in `tag_decisions` keeps what it held before its last operation, and which one that was. Undoing an operation puts that back, as new events, on every row whose last operation it still is. What was changed again since is left alone, and undoing twice does nothing the second time. Undoing the undoing does the first thing again.

A tag that the operation made goes away with it, unless a person has put it on something else since. What a model put it on does not keep it: the model only did because the tag was there, and that comes back with the tag if the undoing is undone.

`before` is derived from the events like the rest of the row, so undoing works the same after a rebuild. When compaction (step 5 of the migration) drops the events that a snapshot covers, the snapshot has to keep `op` and `before`.

## Changing many articles

`POST /items/tags` takes a target: ids, a list, or a search. The daemon finds the articles of the latter two, so none of them needs to have been loaded.

- A list is what `GET /items` shows for the same scope, up to the `asOf` it answered with. Of an unread list, what was read since is still included: reading on does not take rows out of a selection.
- A search is every article that holds all of the words. What a search shows beside those, being near in meaning or holding only some of the words, has no end, and a list of the best fifty cannot be meant by "all".
- What is recorded is which articles they were, one event each, and only where it makes a difference. Putting a tag on an article where only a model had it makes one: it is the person's word from then on.
- 20,000 articles at once at most. `POST /items/find` says which articles a target is, and how many.

Measured on 100,000 articles: tagging 20,000 takes about a second, writing them to storage 0.3 seconds and 2 MB, merging and undoing about a second, and a rebuild of 80,000 tag events two seconds.

## Decisions

| Id | Question | Decision |
| --- | --- | --- |
| D-01 | Name or id | A tag has an id. Renaming is one event, and a rebuild gives the same tag the same id |
| D-02 | Tags by hand and tags by a model | One kind of tag. A tag made by hand is not offered to a model, and its name is not sent to one. Approving a suggestion makes a tag that a model may attach. A person's word on an article goes before the model's |
| D-03 | What "all" means for a search | Articles that hold every word |
| D-04 | A story reported in several places | The tag goes on the one article, like a star, and not on the other reports |
| D-05 | Names | Shown as typed. Two names are the same tag when they differ only in case, width or in how words are separated. No hierarchy |
| D-06 | Tags kept in another reader | Not imported in the first version |

## What uses the database

The queries are the only part that would be written again for another one. `jsonb_to_recordset` writes many rows in one statement, a lock on `tags` keeps a model from attaching a tag while it is being merged, and a search with "all" goes through the search index, in `packages/db/src/search.ts` with the rest of searching.

## Not in the first version

Rules that tag what arrives, colours, tags inside tags, a history of operations, tags as a signal for the interest score, and tags in the MCP server.
