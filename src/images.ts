// Image pipeline for email bodies: base64/raw upload -> structural validation ->
// BLOB in D1 -> served at GET /img/:id with immutable edge caching. Workers have
// no DOM or image decoder, so validation is structural (magic bytes + PNG chunk
// CRCs); a structurally valid image always renders in a mail client, even if its
// pixels are not what the caller intended. PNG/JPEG/GIF only: those are the
// formats every email client renders (WebP is still spotty in Outlook).

export const MAX_IMAGE_BYTES = 1_500_000; // D1 rows cap at 2 MB; leave headroom
export const MAX_IMAGES_PER_SEND = 4;
export const IMAGE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function isUuid(s: string): boolean {
  return UUID_RE.test(s);
}

export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Decode base64 (a data: URI prefix is fine) to bytes. atob() exists in the
// Workers runtime; it throws on invalid input, which we turn into null.
export function decodeBase64(data: string): Uint8Array | null {
  const cleaned = data.replace(/^data:[^,]*?;base64,/i, "").replace(/\s+/g, "");
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function sniffImageType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  return null;
}

// CRC32 with the PNG polynomial, used to verify PNG chunk integrity.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Walk the PNG chunks: the first must be IHDR (13 bytes), every chunk's CRC must
// match, the stream must end at IEND with no trailing bytes. Catches truncation
// and bit flips — the usual "corrupted PNG" cases — without decoding pixels.
function validatePng(bytes: Uint8Array): boolean {
  if (bytes.length < 8 + 25 + 12) return false; // signature + IHDR + IEND minimum
  let pos = 8;
  let first = true;
  while (pos + 8 <= bytes.length) {
    const len = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    if (len > bytes.length || pos + 12 + len > bytes.length) return false; // truncated chunk
    const crcStored =
      ((bytes[pos + 8 + len] << 24) |
        (bytes[pos + 9 + len] << 16) |
        (bytes[pos + 10 + len] << 8) |
        bytes[pos + 11 + len]) >>>
      0;
    if (crc32(bytes, pos + 4, pos + 8 + len) !== crcStored) return false;
    if (first) {
      if (type !== "IHDR" || len !== 13) return false;
      first = false;
    }
    pos += 12 + len;
    if (type === "IEND") return pos === bytes.length;
  }
  return false;
}

function validateJpeg(bytes: Uint8Array): boolean {
  // SOI was checked by the sniffer; require the EOI marker at the end.
  return bytes.length > 4 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
}

function validateGif(bytes: Uint8Array): boolean {
  return bytes.length > 6 && bytes[bytes.length - 1] === 0x3b; // GIF trailer byte
}

export function validateImage(type: string, bytes: Uint8Array): boolean {
  if (type === "image/png") return validatePng(bytes);
  if (type === "image/jpeg") return validateJpeg(bytes);
  if (type === "image/gif") return validateGif(bytes);
  return false;
}

// Natural pixel dimensions from the header — used to size <img> tags in
// markdown. PNG: IHDR width/height (big-endian at bytes 16..23). GIF: logical
// screen descriptor (little-endian at bytes 6..9). JPEG: SOF marker walk.
export function imageDimensions(
  type: string,
  bytes: Uint8Array
): { width: number; height: number } | null {
  if (type === "image/png") {
    if (bytes.length < 24) return null;
    return {
      width: ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0,
      height: ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0,
    };
  }
  if (type === "image/gif") {
    if (bytes.length < 10) return null;
    return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
  }
  if (type === "image/jpeg") return jpegDimensions(bytes);
  return null;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  let pos = 2; // skip SOI
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xff) return null;
    const marker = bytes[pos + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2; // SOI / TEM / RSTn carry no length
      continue;
    }
    if (marker === 0xd9) return null; // EOI reached without a SOF
    const len = (bytes[pos + 2] << 8) | bytes[pos + 3];
    // SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC): height then width, BE
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (len < 7 || pos + 9 > bytes.length) return null;
      return { height: (bytes[pos + 5] << 8) | bytes[pos + 6], width: (bytes[pos + 7] << 8) | bytes[pos + 8] };
    }
    pos += 2 + len;
  }
  return null;
}

// Replace {{img:key}} placeholders in body content with the stored image URLs.
// Returns the rewritten content plus any placeholder keys that had no image.
export function rewriteImagePlaceholders(
  content: string,
  urlFor: (key: string) => string | undefined
): { content: string; missing: string[] } {
  const missing = new Set<string>();
  const out = content.replace(/\{\{img:([a-z0-9_-]+)\}\}/gi, (m, key) => {
    const url = urlFor(key.toLowerCase());
    if (!url) {
      missing.add(key.toLowerCase());
      return m;
    }
    return url;
  });
  return { content: out, missing: [...missing] };
}

// Ids of self-hosted images referenced in content: <origin>/img/<uuid>. Markdown
// only allows absolute https URLs and POST /v1/images returns absolute URLs, so
// origin-prefixed matching covers both the atomic and the pre-uploaded path.
export function extractSelfImageIds(content: string, origin: string): string[] {
  const prefix = `${origin}/img/`;
  const ids = new Set<string>();
  let at = content.indexOf(prefix);
  while (at !== -1) {
    const m = UUID_PREFIX_RE.exec(content.slice(at + prefix.length));
    if (m) ids.add(m[0].toLowerCase());
    at = content.indexOf(prefix, at + prefix.length);
  }
  return [...ids];
}
