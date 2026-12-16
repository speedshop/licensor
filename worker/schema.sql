CREATE TABLE IF NOT EXISTS contents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  position INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  s3_key TEXT,
  style TEXT,
  indent INTEGER DEFAULT 0,
  product INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS index_contents_on_product_and_position ON contents (product, position);

CREATE TABLE IF NOT EXISTS license_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  email TEXT,
  email_changed INTEGER DEFAULT 0,
  product INTEGER DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS index_license_keys_on_key ON license_keys (key);
