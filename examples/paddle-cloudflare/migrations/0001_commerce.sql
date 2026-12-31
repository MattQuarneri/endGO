CREATE TABLE IF NOT EXISTS commerce_events (
  event_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL,
  event_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS commerce_records (
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (collection, id)
);
