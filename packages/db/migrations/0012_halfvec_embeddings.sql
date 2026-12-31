-- Embeddings in half precision, compared one by one.
--
-- The embeddings were the largest thing in the database by far: with their HNSW
-- index, 14 KB for an article of 2.6 KB. Half precision and no index is 3 KB,
-- and moves a cosine distance by less than 0.0001. A search then compares with
-- every embedding, 50 ms for 50,000 of them, and finds the nearest ones for
-- certain, also behind a filter that few of them pass.
--
-- STORAGE PLAIN keeps them in the row. As a separate value each would be looked
-- up through an index of its own while scanning.
--
-- Nothing to do before a model has been configured; see 0004_embeddings.sql.
DO $$
DECLARE
  dimensions integer;
BEGIN
  SELECT atttypmod INTO dimensions
  FROM pg_attribute
  WHERE attrelid = to_regclass('item_embeddings') AND attname = 'embedding' AND NOT attisdropped;

  IF dimensions > 0 THEN
    DROP INDEX IF EXISTS item_embeddings_hnsw;
    EXECUTE format(
      'ALTER TABLE item_embeddings
         ALTER COLUMN embedding TYPE halfvec(%s) USING embedding::halfvec(%s),
         ALTER COLUMN embedding SET STORAGE PLAIN',
      dimensions, dimensions
    );
  END IF;
END
$$;
