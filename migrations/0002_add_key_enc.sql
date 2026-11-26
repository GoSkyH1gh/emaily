-- Stores the app key encrypted with AES-GCM under a key derived from
-- ADMIN_SECRET, so an admin can view a key again via GET /admin/apps/:id/key.
-- Existing rows have NULL here and can only be recovered by rotating.
ALTER TABLE apps ADD COLUMN key_enc TEXT;
