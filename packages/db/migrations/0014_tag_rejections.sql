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

-- What tagKey() in packages/core makes of a word. The words a model suggested
-- were once kept without NFKC, so two of them can be the same.
CREATE FUNCTION tag_key(word text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN COALESCE(NULLIF(trim('-' FROM regexp_replace(
  lower(normalize(word, NFKC) COLLATE pg_c_utf8), '[\s-]+', '-', 'g')), ''), word);

INSERT INTO tag_rejections (user_id, word, changed_at, op, recorded)
SELECT u.id, tag_key(v.slug), max(date_trunc('milliseconds', v.created_at)), 'before-events', false
FROM tag_vocabulary v
CROSS JOIN (SELECT id FROM users WHERE id = '00000000-0000-0000-0000-000000000001') u
WHERE v.status = 'rejected'
GROUP BY u.id, tag_key(v.slug);

-- Suggestions are compared with rejections and with tags by this form.
UPDATE tag_vocabulary v SET observations = word.total
FROM (
  SELECT id, sum(observations) OVER (PARTITION BY tag_key(slug))::int AS total
  FROM tag_vocabulary
) word
WHERE word.id = v.id AND word.total <> v.observations;
DELETE FROM tag_vocabulary v
USING tag_vocabulary other
WHERE tag_key(other.slug) = tag_key(v.slug) AND other.id > v.id;
UPDATE tag_vocabulary SET slug = tag_key(slug) WHERE slug <> tag_key(slug);

ALTER TABLE tag_vocabulary DROP COLUMN status;
