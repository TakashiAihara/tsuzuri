-- item_state becomes derived: the daemon records every read, star and skip as
-- an event in storage, and this table is the fold of those events.
--
-- It no longer refers to items. What a person marked is recorded whether or not
-- the item has been loaded: a rebuild writes the state first and the items
-- after it, and a load that stops half way has left items out. With the
-- reference, the state of those items would have to be dropped and would not
-- come back when they do. Every reader starts from items or joins them, so a
-- row that is waiting for its item is never shown.
ALTER TABLE item_state DROP CONSTRAINT item_state_item_id_fkey;
