ALTER TABLE goals ADD COLUMN discover boolean NOT NULL DEFAULT false;
ALTER TABLE goals ADD COLUMN sharing boolean NOT NULL DEFAULT false;
CREATE TABLE connections_social (
 viewer integer REFERENCES goals ON DELETE CASCADE,
 author integer REFERENCES goals ON DELETE CASCADE,
 state text NOT NULL CHECK(state IN ('following','dismissed','removed')),
 PRIMARY KEY(viewer,author), CHECK(viewer<>author)
);
CREATE INDEX followers ON connections_social(author,state);
CREATE TABLE posts (
 id serial PRIMARY KEY, goal integer NOT NULL REFERENCES goals ON DELETE CASCADE,
 milestone text NOT NULL, created timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX latest_posts ON posts(goal,id DESC);
