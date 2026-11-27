-- Natural pixel dimensions of an image, parsed from its header at upload
-- (PNG IHDR / JPEG SOF / GIF logical screen descriptor). NULL for rows created
-- before this migration. Used to size <img> tags in markdown: width defaults to
-- min(natural width, 440px content column) unless the image syntax overrides it
-- with {w=N}.
ALTER TABLE images ADD COLUMN width INTEGER;
ALTER TABLE images ADD COLUMN height INTEGER;
