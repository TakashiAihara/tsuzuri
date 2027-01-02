-- Read only because its picture was on the screen: nobody opened the article.
-- Such a read says nothing about what the reader is interested in.
ALTER TABLE item_state ADD COLUMN glanced boolean NOT NULL DEFAULT false;
