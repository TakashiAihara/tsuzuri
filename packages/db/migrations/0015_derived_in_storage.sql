-- What the models made is kept in storage too, and written there in batches.
--
-- PostgreSQL holds it first, and here is what storage does not have yet. On the
-- first start with this that is everything. See packages/db/src/derived.ts.
ALTER TABLE enrichments ADD COLUMN stored boolean NOT NULL DEFAULT false;
CREATE INDEX enrichments_unstored ON enrichments (created_at) WHERE NOT stored;

ALTER TABLE item_tags ADD COLUMN stored boolean NOT NULL DEFAULT false;
CREATE INDEX item_tags_unstored ON item_tags (created_at) WHERE NOT stored;

-- A table of its own for the embeddings. Setting a column of a row writes the
-- row again, and theirs are 2 KB and more.
CREATE TABLE unstored_embeddings (
  item_id    text PRIMARY KEY REFERENCES items (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX unstored_embeddings_by_age ON unstored_embeddings (created_at);

-- Not there before a model has been configured; see 0004_embeddings.sql.
DO $$
BEGIN
  IF to_regclass('item_embeddings') IS NOT NULL THEN
    INSERT INTO unstored_embeddings (item_id, created_at)
    SELECT item_id, created_at FROM item_embeddings;
  END IF;
END
$$;

-- What was thrown away. Storage still has it, and a row that is no newer than
-- this is not taken from there, whenever that is read.
CREATE TABLE discarded_enrichments (
  model          text NOT NULL,
  prompt_version text NOT NULL,
  at             timestamptz NOT NULL,
  PRIMARY KEY (model, prompt_version)
);
CREATE TABLE discarded_embeddings (
  -- Where storage has those that can be compared with each other.
  place text PRIMARY KEY,
  at    timestamptz NOT NULL
);
