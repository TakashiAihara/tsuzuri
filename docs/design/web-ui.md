# Web UI

Status: the first version is built (issue #8). What it leaves out is listed at the end.

## Summary

- The bar is reading every day in a browser instead of in another reader, from a desk with the keyboard and from a phone with a thumb.
- `apps/web` is React with TanStack Router and Query, Tailwind and components in the manner of shadcn/ui, built by Vite into static files. The daemon serves them at `/ui/`. One process, nothing to configure.
- It is a client of the daemon's HTTP API like the CLI and the MCP server, and has no endpoint of its own.

## What is being read

Three words carry the whole UI.

- A scope is everything, a label, a feed, or a tag. It is what the sidebar chooses.
- Show is which of its items: unread, all, or starred. A tag shows all of them unless it is told, because what is under one was kept to come back to.
- A view is how that list looks: display mode, order, and headings.

Scope and show are in the address, with the open article, so a list can be bookmarked, a reload shows the same thing, and Back closes the article. However many articles are read one after the other, that is one step back and not one per article.

## Lists

- A list keeps what it showed until it is asked for again (`R`, or going to it from the sidebar). Articles that are read turn grey and stay. Fetching again behind the reader's back would take them out of an unread list while the next one is being looked for. When something newer has arrived, a button says so.
- Pages of 50 load ahead of the reader. They continue behind an item and not at an offset (`after`), so reading in between skips nothing.
- Opening an article marks it read. Scrolling past one does not, except on the [picture wall](#the-picture-wall).
- What is marked is shown at once and sent behind it. It is kept beside what the daemon answered and laid over it (`src/data/marks.ts`), so an answer that was already on its way does not undo it, and a mark that could not be saved falls back to what the daemon has.
- Marking a list read (`Shift+A`) covers all of it, loaded or not, up to the moment the list was fetched. In a starred list it covers what is loaded, because the daemon marks by label, feed and time and not by star. There is no question before it, because `Z` takes it back, except for what was opened since.
- When an unread list has nothing left, it offers the next label or feed that has, and `J` goes there. Read to its end one by one, it says so first, and the next `J` goes. A key that is held down stops at the end.
- `/` searches within the label or feed it is pressed in, says so, and offers everything beside it.
- A page that cannot be loaded leaves the list as it is and offers to try again below it.

## Tags

What a tag is and what "all" means is in [tags.md](tags.md). Here is how it is done by hand.

- `T` opens a box for the article the keys are on. Typing part of a name finds a tag, a name there is none of makes one, and `Enter` puts it on and closes. On a tag that the article has, it takes it off. With `Shift+Enter` the box stays for the next one.
- `X` picks an article, and a click with Shift on a row everything from the one picked last. `Shift+S` picks the whole list, loaded or not, or every article with all the words of a search. A list by interest ends after the best 200, and it is those. `T` and `Shift+T` are then about what is picked. It stays picked afterwards, for the next thing to do with it, until `Esc` or another list.
- What is picked are articles and not the list: the daemon says at once which ones a whole list is. So everything under one tag can be taken off it and put under another, although it is in no list of the first by then.
- Picking the whole of a search leaves some rows without a mark. A search also shows articles that are only near in meaning, and those are not among them.
- The box shows which tags the articles have when all of them are on the page. When they are not, `T` only puts on, and `Shift+T` takes off.
- Tags are put in order from the sidebar: a new name, a merge, a deletion. A name that is taken offers to merge the two. None of them asks first, because `Z` takes back the last one, whatever it was about.
- A change is shown when the daemon has made it, unlike a read or a star. After a merge or an undo only the daemon knows which article has what, so the page asks for the tags of the articles it shows (`POST /tags/of-items`) and keeps the list as it is. `Z` pressed before that already means this change.
- A tag that a model attached has a dashed edge, until the reader puts it on by hand, by choosing it with `T`, or takes it off.

## Display (target feature 4)

| Setting | Values |
| --- | --- |
| Display mode | list, expanded, column, card, magazine, on keys 1 to 5 as in Inoreader, and pictures on 6 |
| Order | newest first, oldest first, by interest |
| Headings | one per day, or none |
| Titles | under each picture, or not at all. Only for pictures |

- Kept per scope. A label or feed without settings of its own follows the list of everything, setting by setting: a label that was given an order still follows when the display mode changes.
- Kept in the browser and not by the daemon. The right display mode on a phone is not the right one on a desk, and the two should not overwrite each other. The cost is that a second desk starts from the defaults. If that turns out to matter, a setting becomes an event keyed by the scope, as labels were designed to allow (`parquet-store-migration.md`, step 3).
- A card is its picture: large, in one shape for all, with the title and the feed under it and no excerpt. An article without a picture has its first lines in that place. Magazine is the mode for reading titles and excerpts, so card does not have to be.
- An article opens in place, below its row's neighbours, in every mode but two. Column shows it beside the list, and pictures over it. A screen too narrow for two columns shows magazine instead.

## The picture wall

For a feed of pictures, such as the results of a picture search: what is new is looked through from top to bottom, and opening something is the exception.

- Every picture has its own shape. They stand in columns of one width, two on a phone, and the next one always goes to the shortest column.
- What is being looked at does not move. No feed says what shape a picture has, so a picture gets its place when its shape is known, in the order of the list, and keeps it (`src/reading/wall.ts`). They are fetched 30 at a time, ahead of the reader. When nothing has arrived for three seconds, those that hold up the others get places of a usual shape and are fitted into them.
- An article opens over the wall, its picture first. In between the pictures it would push them apart. `Space` scrolls the wall when none is open, and `J` and `N` begin with what is in sight.
- An article without a picture, or with one that cannot be shown, is a tile with its title and first words.
- When the columns change, because the window or a setting did, the page scrolls to what was at the top of the screen.

What counts as read:

- A picture that has loaded and was on the screen by half, or by half a screen when it is taller than that, makes its article read. One that was scrolled past before it had loaded stays unread, and so does a tile with only words: nobody can tell whether it was read.
- Nothing fades or vanishes while it is looked at. The next time the unread list is fetched it has only what is new.
- It happens once per picture for as long as the list is on the page. What the reader makes unread again stays so, although it is still on the screen.
- A button says how many were read this way since the list was opened and makes them unread again, without those that were opened. So does `Z`, while it has nothing else to take back: what goes on by itself must not get in the way of undoing what was done on purpose.
- Such a read is recorded as a glance (`docs/glossary.md`). The interest profile is not built from glances. A hundred pictures go by for one that is opened, and the one says what the reader likes. Only where a ranked list makes room for the subscriptions that are read least do glances count: one that is looked through is not being missed. Opening one that was glanced at makes it a read like any other.
- Glances are sent together every five seconds, and before anything else that is sent or a list that is fetched. Each change would otherwise be an object in storage for an installation without a disk (`SPOOL_ENABLED=false` in [serverless.md](serverless.md)). A tab that is closed loses at most those five seconds, and then they are unread.

## Keys (target feature 5)

The keys are Inoreader's, from the table in `docs/target-features.md`. `apps/web/src/reading/keys.ts` is the list, and `H` or `?` shows it. Where they differ:

- `F` and `L` both star. tsuzuri has one mark for keeping an article, not a "read later" and a "like".
- `Space` scrolls down the open article, and from its end goes to the next. `docs/target-features.md` could not confirm what Inoreader does. This is what Google Reader did, and it lets one key read a whole list.
- The arrow keys scroll, as in any page.
- After `G`, a key that makes no pair with it does nothing. `G` and then `Shift+A` is a slip away from `G A`, and would mark everything read.
- `V` and `B` both open the original in a new tab. A page cannot open one in the background.
- `T` tags, as in Inoreader. `Shift+T`, `X` and `Shift+S` are not in the table. `Z` undoes the last change to many articles or to tags, which is not there either.
- `W` (load the full text), `Q` (translate), `E`, `A` and `Shift+D` / `Shift+R` are free. What they would do is not built, and translating will not be (D30 in p3-scoring-enrichment-clustering-digest.md).

Letters are read with Shift and not by case, so Caps Lock changes nothing. Digits are read by the physical key, because Shift+2 is `@` on one layout and `"` on another. Letters also work while a Japanese input method is on.

## Articles from strangers

A feed's markup is shown on the origin that the API is on, and the API has no password. A script in an article could read and change everything. Three things stand in its way, each enough by itself for the usual case:

- DOMPurify cleans the body before it is shown (`src/article/sanitize.ts`). Of the attributes, only those that say something about the text stay. A style could cover the page or make it unreadable in the dark, and a role could pass for one of the page's own menus. An embedded frame becomes a link to what it showed.
- The page's Content-Security-Policy allows no script but the UI's own files, no request but to the daemon, no form and no frame (`apps/daemon/src/ui.ts`).
- The daemon refuses changes that a browser makes for a page of another site (`apps/daemon/src/same-site.ts`).

Pictures load from wherever the article says, without a referrer. The site that serves them sees the reader's address, as with any reader that does not pass pictures through a server.

## Checks

- `src/reading/*.test.ts`: keys, settings, the sidebar and dates, as plain functions.
- `src/app.test.tsx`: the whole UI driven by key presses, in a DOM without a layout and against a daemon in memory.
- `e2e/`: Chrome against the real daemon with made-up feeds: where the page scrolls to, whether anything is wider than a phone, what of a wall of pictures counts as read, and an article that attacks the page. CI runs it and keeps the pictures. `bun apps/web/e2e/serve.ts` starts the same daemon to look at by hand.

## Not in this version

- Changing subscriptions and labels, and answering the tags a model suggests. The CLI does it; the API is there.
- Grouping a label's list by feed. It needs an order by feed from the daemon, because a list is loaded page by page.
- Showing which other reports a story has. The row says how many.
- Signing in. Who can reach the daemon can read and change everything, so it belongs behind a VPN or a proxy that asks.
