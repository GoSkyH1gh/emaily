// Email template: full-bleed per-app generative header (dithered gradient that
// disintegrates into strays) + card chrome. All inline CSS / tables, no images,
// no external assets — email-safe. Header stays under Gmail's ~102 KB clip.

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function stripTags(s: string): string {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

// ---- deterministic hash/noise (seeded per app, so each app's header is unique but stable) ----

function hash32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
function cellNoise(seed: number, x: number, y: number): number {
  let h = seed ^ Math.imul(x + 1, 0x9e3779b1) ^ Math.imul(y + 1, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 16), 0x21f0aaad); h = Math.imul(h ^ (h >>> 15), 0x735a2d97); h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}
function noise2(seed: number, x: number, y: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = cellNoise(seed, xi, yi), b = cellNoise(seed, xi + 1, yi);
  const c = cellNoise(seed, xi, yi + 1), d = cellNoise(seed, xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
// Interleaved Gradient Noise in [0, 1): high-frequency pixel dither without 4x4 grid lines
function ign(x: number, y: number): number {
  const v = 0.06711056 * x + 0.00583715 * y;
  const f = 52.9829189 * (v - Math.floor(v));
  return f - Math.floor(f);
}
function hslToHex(h: number, s: number, l: number): string {
  h = ((h % 360) + 360) % 360; s /= 100; l /= 100;
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; } else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; } else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
  const to = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

// "#rgb"/"#rrggbb"/"rrggbb" -> hue 0-359, or null if invalid / unsaturated (grey)
export function hexToHue(hex: string): number | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const r = parseInt(h.slice(0, 2), 16) / 255, g = parseInt(h.slice(2, 4), 16) / 255, b = parseInt(h.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const d = max - min;
  if (d < 0.02) return null; // grey: no hue, reject
  let hue: number;
  if (max === r) hue = ((g - b) / d) % 6;
  else if (max === g) hue = (b - r) / d + 2;
  else hue = (r - g) / d + 4;
  return Math.round(((hue * 60) + 360) % 360);
}

// ---- layout ----
const COLS = 75, SOLID_FLOOR = 6, CW = 8, CH = 8;

// ---- continuous fade field ----
const FADE_CENTER = 12.0;
const WAVE_AMP = 2.7;
const FADE_SPAN = 14;
const GAMMA = 2.4;
const CLUMP_SIZE = 2.6;
const CLUMP_SHIFT = 2.0;

// ---- fade toward white ----
const L_TOP = 64, L_BOTTOM = 91;
const SAT_LOSS = 0.5;

type Cell = { h: number; s: number; baseL: number; dither: number; stray: boolean } | null;

function renderBand(appId: string, salt: string, hueOverride: number | null): string {
  const seed = hash32('emaily:' + appId); // fallback core color when no hue stored
  const nseed = seed ^ hash32('emaily:salt:' + appId + ':' + salt); // per-email variation
  const hue0 = hueOverride ?? seed % 360, drift = 40 + (seed % 50), sat0 = 55 + (seed % 20);
  const totalRows = Math.ceil(FADE_CENTER + WAVE_AMP + FADE_SPAN) + 1;
  const colorFadeRows = totalRows - SOLID_FLOOR;
  const grid: Cell[][] = Array.from({ length: totalRows }, () => Array(COLS).fill(null));

  const ditherOx = nseed & 0xff, ditherOy = (nseed >>> 8) & 0xff;

  const colorAt = (x: number, y: number, stray: boolean, ditherScale: number): Cell => {
    const nx = x / (COLS - 1);
    // Isotropic cell-space noise so color variation never stretches into horizontal bands
    const hue = hue0 + drift * nx + (noise2(nseed ^ 0x3333, x / 14, y / 10) - 0.5) * 24;
    const sat = clamp(sat0 * (0.78 + 0.44 * noise2(nseed ^ 0x6666, x / 10, y / 8)), 0, 100);
    const lnoise = (noise2(nseed ^ 0x4444, x / 12, y / 8) - 0.5) * 7;

    // Blue-noise-like dither (IGN + subtle grain) so there are no repeating grid lines
    const rawDither = (ign(x + ditherOx, y + ditherOy) - 0.5) * 0.8 + (cellNoise(nseed ^ 0x9999, x, y) - 0.5) * 0.2;
    const dither = rawDither * 5.5 * ditherScale;

    // Subtle perceptual balance so ~60deg yellow doesn't blow out brighter than neighbors
    const yellowWeight = Math.pow(Math.max(0, Math.cos(((hue - 60) * Math.PI) / 180)), 2);

    if (y < SOLID_FLOOR) {
      const ny = y / (SOLID_FLOOR - 1);
      return {
        h: hue,
        s: sat,
        baseL: clamp(L_TOP + 3 * Math.pow(1 - ny, 1.4) + lnoise - 3 * yellowWeight, 0, 100),
        dither,
        stray,
      };
    }

    const t = clamp((y - SOLID_FLOOR + 1) / colorFadeRows, 0, 1);
    const wash = Math.pow(t, 1.35);
    const j = (k: number) => cellNoise(seed ^ k, x, y) - 0.5;
    return {
      h: hue + j(0x71) * 20 * t,
      s: clamp(sat * (1 - SAT_LOSS * wash) * (1 + j(0x72) * 0.35 * t), 0, 100),
      baseL: clamp(
        L_TOP + (L_BOTTOM - L_TOP) * wash + lnoise * (1 - wash) - 3 * yellowWeight * (1 - wash) + j(0x73) * 4 * t,
        0,
        100
      ),
      dither,
      stray,
    };
  };

  for (let x = 0; x < COLS; x++) {
    const nx = x / (COLS - 1);
    const w1 = clamp((noise2(nseed ^ 0xC1, nx * 4.5, 0.5) - 0.5) * 3.2, -1, 1);
    const w2 = clamp((noise2(nseed ^ 0xC2, nx * 11, 0.5) - 0.5) * 3.2, -1, 1);
    const fadeStart = FADE_CENTER + (w1 * 0.7 + w2 * 0.3) * WAVE_AMP;

    for (let y = 0; y < totalRows; y++) {
      let p = 1;
      if (y >= SOLID_FLOOR) {
        const rawD = y - fadeStart;
        const rawU = clamp(rawD / FADE_SPAN, 0, 1);
        const cNoise = clamp((noise2(nseed ^ 0xA, x / CLUMP_SIZE, y / CLUMP_SIZE) - 0.5) * 3.2, -1, 1);
        const effD = rawD + cNoise * CLUMP_SHIFT * (1 - 0.55 * rawU);
        const u = clamp(effD / FADE_SPAN, 0, 1);
        p = u <= 0 ? 1 : Math.pow(1 - u, GAMMA);
        if (cellNoise(nseed ^ 0x5157, x, y) >= p) continue;
      }

      const ditherProgress = clamp((y - (fadeStart - 6)) / 13, 0, 1);
      const ditherScale = Math.pow(1 - ditherProgress, 1.6) * Math.sqrt(p);

      grid[y][x] = colorAt(x, y, y >= fadeStart, ditherScale);
    }
  }

  // lightness never decreases downward in a column, so the dissolve reads cleanly
  for (let x = 0; x < COLS; x++) {
    let prev = -1;
    for (let y = SOLID_FLOOR - 1; y < totalRows; y++) {
      const c = grid[y][x];
      if (!c) continue;
      if (y >= SOLID_FLOOR && c.baseL < prev) c.baseL = prev;
      prev = c.baseL;
    }
  }

  let rows = totalRows;
  while (rows > SOLID_FLOOR && grid[rows - 1].every(c => !c)) rows--;

  let rowsHtml = '';
  for (let y = 0; y < rows; y++) {
    let tds = '', run = 0;
    const flush = () => {
      if (run > 0) {
        tds += run === 1
          ? `<td width="${CW}" height="${CH}" bgcolor="#ffffff"></td>`
          : `<td colspan="${run}" height="${CH}" bgcolor="#ffffff"></td>`;
        run = 0;
      }
    };
    for (let x = 0; x < COLS; x++) {
      const c = grid[y][x];
      if (!c) run++;
      else {
        flush();
        const hex = hslToHex(c.h, c.s, clamp(c.baseL + c.dither, 0, 100));
        tds += `<td width="${CW}" height="${CH}" bgcolor="${hex}"></td>`;
      }
    }
    flush();
    rowsHtml += `<tr>${tds}</tr>`;
  }
  return `<table class="emaily-band" cellpadding="0" cellspacing="0" border="0" width="100%">${rowsHtml}</table>`;
}

export const SANS = "-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";

export function renderTemplate(opts: { appName: string; subject: string; contentHtml: string; salt: string; hue: number | null }): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<style>
@media (prefers-color-scheme: dark) {
body { background:#0d0d17 !important; }
.emaily-card { background:#1b1b2e !important; }
.emaily-label { color:#9a9ab8 !important; }
.emaily-title { color:#f2f2fa !important; }
.emaily-content { color:#c9c9de !important; }
.emaily-footer { color:#6d6d8f !important; }
.emaily-band td[bgcolor="#ffffff"] { background:transparent !important; }
.md-code, .md-pre { background:#262640 !important; }
.md-quote { border-left-color:#4a4a6e !important; }
.md-hr { border-top-color:#4a4a6e !important; }
.md-link { color:#a5b4fc !important; }
}
</style></head>
<body class="emaily-body" bgcolor="#e9ebf9" style="margin:0;padding:0;background:#e9ebf9;">
<div style="padding:24px 16px;">
<div class="emaily-card" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;">
${renderBand(opts.appName, opts.salt, opts.hue)}
<div style="padding:8px 36px 28px 36px;text-align:center;">
<div class="emaily-label" style="font-family:${MONO};font-size:11px;letter-spacing:0.12em;color:#5c5c7a;margin-bottom:10px;">${escapeHtml(opts.appName)}</div>
<h1 class="emaily-title" style="font-family:${SANS};font-size:22px;font-weight:700;margin:0;color:#17172b;">${escapeHtml(opts.subject)}</h1>
<table align="center" cellpadding="0" cellspacing="0" width="440" style="margin:16px auto 0 auto;"><tr>
<td class="emaily-content" style="font-family:${MONO};font-size:13px;line-height:1.7;color:#3f3f5a;text-align:left;">${opts.contentHtml}</td>
</tr></table>
<div class="emaily-footer" style="font-family:${MONO};font-size:10px;color:#8a8aa3;margin-top:22px;">via emaily</div>
</div></div></div>
</body></html>`;
}
