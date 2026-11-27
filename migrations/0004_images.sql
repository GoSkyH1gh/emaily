-- Images embedded in email bodies. `data` is a BLOB: bind a Uint8Array, never
-- base64 text (base64 would inflate the row ~33% against D1's 2 MB row cap).
--
-- `referenced` is set to 1 when a send referencing the image is accepted; the
-- nightly cron only deletes unreferenced images (uploaded but never sent) after
-- IMAGE_ORPHAN_GRACE_DAYS. Referenced images are kept forever so old emails keep
-- rendering. Served publicly at GET /img/:id — the UUID is the capability.
CREATE TABLE images (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(id),
  type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL,
  referenced INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX images_app_idx ON images(app_id);
