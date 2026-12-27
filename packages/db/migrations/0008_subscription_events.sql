-- Subscriptions become derived: the daemon records every change to one as an
-- event in storage, and `sources` is the projection of those events.
--
-- labels are the names a person files a subscription under, many per
-- subscription. An array rather than a table of its own because a label has no
-- identity or settings: it exists while a subscription carries it. Not to be
-- confused with tag_vocabulary, which holds the tags put on articles.
ALTER TABLE sources ADD COLUMN labels text[] NOT NULL DEFAULT '{}';

-- What is due is the collector's decision, from its own state in storage.
DROP INDEX sources_due;
