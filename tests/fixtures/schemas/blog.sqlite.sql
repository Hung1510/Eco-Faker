PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS authors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE [posts] (
  id INTEGER PRIMARY KEY,
  author_id INTEGER NOT NULL REFERENCES authors(id) ON DELETE CASCADE,
  reply_to INTEGER REFERENCES posts,
  title TEXT NOT NULL CHECK (length(title) <= 40),
  slug TEXT NOT NULL,
  body,
  score REAL,
  published_at INTEGER,
  UNIQUE (author_id, slug)
);
CREATE TABLE tags (name TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE post_tags (
  post_id INTEGER NOT NULL REFERENCES posts(id),
  tag TEXT NOT NULL REFERENCES tags(name),
  position INTEGER NOT NULL,
  PRIMARY KEY (post_id, tag)
);
CREATE TRIGGER touch AFTER INSERT ON posts BEGIN
  UPDATE posts SET score = 0 WHERE id = NEW.id AND score IS NULL;
END;
