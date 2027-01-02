-- The words a person does not want as a tag, apart from what a model suggested.
--
-- Rejecting a suggestion is a decision, and from here on an event in storage
-- like the other ones about tags (packages/core/src/tag.ts). What is left in
-- tag_vocabulary is counted from the answers of the models.
CREATE TABLE tag_rejections (
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  word       text NOT NULL,
  changed_at timestamptz NOT NULL,
  op         text NOT NULL,
  -- Whether an event says so. Not yet for those made before this table, and the
  -- daemon records them when it opens the tags. A flag and not the absence of
  -- events: there may be events about tags that are older than this.
  recorded   boolean NOT NULL DEFAULT true,
  PRIMARY KEY (user_id, word)
);

INSERT INTO tag_rejections (user_id, word, changed_at, op, recorded)
SELECT u.id, v.slug, date_trunc('milliseconds', v.created_at), 'before-events', false
FROM tag_vocabulary v
CROSS JOIN (SELECT id FROM users WHERE id = '00000000-0000-0000-0000-000000000001') u
WHERE v.status = 'rejected';

ALTER TABLE tag_vocabulary DROP COLUMN status;
