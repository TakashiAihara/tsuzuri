-- The picture that stands for an article in a list. A subscription without a
-- feed document names it in its rule, so it is a column of its own rather than
-- something to dig out of content_html, which such an article may not have.
-- Items fetched before this have none, in storage either.
ALTER TABLE items ADD COLUMN image_url text;
