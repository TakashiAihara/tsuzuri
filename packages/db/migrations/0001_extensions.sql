-- Required extensions.
--
--   vector    embedding storage and distance for relevance scoring.
--
-- PGroonga was the second one until 0011_search_bigrams.sql. Databases from
-- before that have it installed and no longer use it; new ones do without, so
-- that a PostgreSQL that does not offer it will do.

CREATE EXTENSION IF NOT EXISTS vector;
