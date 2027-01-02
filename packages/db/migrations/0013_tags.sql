-- Tags a person puts on articles.
--
-- Both tables are derived: every change is an event in storage, and these are
-- the fold of the events (packages/core/src/tag.ts). Like item_state they refer
-- to nothing. A rebuild writes them before the items, and a deleted tag keeps
-- its row, so that undoing brings it back with its articles.
--
-- op is the operation that changed a row last, and before what the row held
-- until then. Undoing an operation is putting `before` back wherever `op` is
-- still that one, and so leaves alone what was changed since.
CREATE TABLE tags (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name        text NOT NULL,
  -- What two names have in common when they are the same tag. Not unique here:
  -- the daemon checks it, and a constraint would stop a rebuild over it.
  key         text NOT NULL,
  -- Whether a model may attach it.
  by_model    boolean NOT NULL,
  created_at  timestamptz NOT NULL,
  deleted     boolean NOT NULL DEFAULT false,
  -- The tag that took its place, for one that was merged.
  merged_into uuid,
  changed_at  timestamptz NOT NULL,
  op          text NOT NULL,
  -- null when the tag had not been there.
  before      jsonb
);

CREATE TABLE tag_decisions (
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  tag_id     uuid NOT NULL,
  item_id    text NOT NULL,
  -- null: nobody has decided, and what a model attached counts.
  decision   text CHECK (decision IN ('on', 'off')),
  changed_at timestamptz NOT NULL,
  op         text NOT NULL,
  before     text CHECK (before IN ('on', 'off')),
  PRIMARY KEY (user_id, tag_id, item_id)
);

CREATE INDEX tag_decisions_by_item ON tag_decisions (item_id);
CREATE INDEX tag_decisions_by_op ON tag_decisions (op);

-- The vocabulary keeps what a model suggested and nobody has taken up. A tag
-- that was approved is a tag like any other, and one a model may attach.
INSERT INTO tags (id, user_id, name, key, by_model, created_at, changed_at, op)
SELECT v.id, u.id, v.label,
       -- What tagKey() makes of the name. The slug was made without NFKC.
       COALESCE(NULLIF(trim('-' FROM regexp_replace(
         lower(normalize(v.label, NFKC) COLLATE pg_c_utf8), '[\s-]+', '-', 'g')), ''), v.slug),
       true, v.created_at,
       date_trunc('milliseconds', COALESCE(v.approved_at, v.created_at)), 'before-events'
FROM tag_vocabulary v
CROSS JOIN (SELECT id FROM users WHERE id = '00000000-0000-0000-0000-000000000001') u
WHERE v.status = 'approved';

INSERT INTO tag_decisions (user_id, tag_id, item_id, decision, changed_at, op)
SELECT '00000000-0000-0000-0000-000000000001', tag_id, item_id, 'on',
       date_trunc('milliseconds', created_at), 'before-events'
FROM item_tags
WHERE source = 'manual';

-- What is left in item_tags is what a model attached.
ALTER TABLE item_tags DROP CONSTRAINT item_tags_tag_id_fkey;
DELETE FROM item_tags WHERE source = 'manual';
ALTER TABLE item_tags DROP COLUMN source;

DELETE FROM tag_vocabulary WHERE status = 'approved';
ALTER TABLE tag_vocabulary DROP COLUMN approved_at;
ALTER TABLE tag_vocabulary DROP CONSTRAINT tag_vocabulary_status_check;
ALTER TABLE tag_vocabulary ADD CONSTRAINT tag_vocabulary_status_check
  CHECK (status IN ('candidate', 'rejected'));
