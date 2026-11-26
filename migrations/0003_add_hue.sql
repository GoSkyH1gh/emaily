-- Optional per-app core hue (0-359). NULL = derive from the app name hash.
-- Set via POST /admin/apps {"name": "...", "color": "#4f46e5"} (hex or hue number);
-- when omitted a random hue is generated. Editable via PATCH /admin/apps/:id.
ALTER TABLE apps ADD COLUMN hue INTEGER;
