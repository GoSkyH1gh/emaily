// Minimal markdown -> email-safe HTML renderer, no dependencies. Workers have
// no DOM (so no DOMPurify); instead we parse a practical subset and escape every
// literal ourselves. Raw HTML inside the markdown is escaped, never passed
// through — this is the "safe" rich format, unlike body.format "html".
//
// Supported: paragraphs (soft line breaks become <br>), ATX headings (#-###),
// bullet and numbered lists (one level, with indented continuation lines),
// blockquotes, fenced code blocks, ---, and inline `code`, **bold**, *italic*,
// [links](https://...) (http/https/mailto only) and images
// ![alt](https://...) with an optional {w=320, align=center} suffix (https only
// for the URL). Images render as block <img> tags, centered by default, width
// = min(natural width, 440px column) unless {w=N} overrides (clamped to 440).
//
// All output carries inline styles plus an md-* class so the template's
// dark-mode media query can override colors (see renderTemplate in src/mail.ts).
import { escapeHtml, SANS } from "./mail";

const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";

const P_STYLE = "margin:0 0 12px 0;";
const H_STYLE: Record<number, string> = {
  1: `font-family:${SANS};font-size:17px;font-weight:700;margin:0 0 10px 0;`,
  2: `font-family:${SANS};font-size:15px;font-weight:700;margin:0 0 8px 0;`,
  3: `font-family:${SANS};font-size:13px;font-weight:700;margin:0 0 8px 0;`,
};
const UL_STYLE = "margin:0 0 12px 0;padding-left:22px;";
const OL_STYLE = "margin:0 0 12px 0;padding-left:24px;";
const LI_STYLE = "margin:0 0 4px 0;";
const LINK_STYLE = "color:#4f46e5;text-decoration:underline;";

// The content column in the template is 440px wide (600px card, 36px padding,
// fixed 440px content table), so images never render wider than that.
const IMG_MAX_WIDTH = 440;

// Natural pixel dimensions of self-hosted images, keyed by URL. Supplied by
// the caller (dimensions are parsed from the file header at upload time).
export type ImageMeta = (url: string) => { width: number; height: number } | null;

function imgTag(
  url: string,
  alt: string,
  opts: { w?: number; align: string },
  imageMeta?: ImageMeta
): string {
  const natural = imageMeta?.(url)?.width ?? null;
  const w =
    opts.w !== undefined
      ? Math.min(Math.max(Math.round(opts.w), 1), IMG_MAX_WIDTH)
      : natural !== null
        ? Math.min(natural, IMG_MAX_WIDTH)
        : null;
  const margin =
    opts.align === "left" ? "0 0 12px 0" : opts.align === "right" ? "0 0 12px auto" : "0 auto 12px";
  const style = `display:block;${w !== null ? `width:${w}px;` : ""}max-width:100%;height:auto;border-radius:8px;margin:${margin};`;
  return `<img class="md-img" src="${escapeHtml(url)}" alt="${escapeHtml(alt)}"${w !== null ? ` width="${w}"` : ""} style="${style}">`;
}

// Plain-text form of image syntax for the text part: ![alt](url){…} becomes
// "alt (url)" (or just the url when alt is empty); the {…} suffix is dropped.
export function imageSyntaxToText(md: string): string {
  return md.replace(/!\[([^\]]*)\]\((https:\/\/[^)\s]+)\)(\{[^}]*\})?/gi, (_m, alt, url) =>
    alt ? `${alt} (${url})` : url
  );
}
const CODE_STYLE = `font-family:${MONO};font-size:12px;background:#eef0fa;padding:1px 4px;border-radius:4px;`;
const PRE_STYLE = "margin:0 0 12px 0;padding:10px 12px;background:#eef0fa;border-radius:6px;overflow-x:auto;";
const PRE_CODE_STYLE = `font-family:${MONO};font-size:12px;`;
const QUOTE_STYLE = "margin:0 0 12px 0;padding:2px 0 2px 14px;border-left:3px solid #c7cbe8;";
const HR_STYLE = "border:none;border-top:1px solid #c7cbe8;margin:0 0 12px 0;";

const INLINE_SPECIAL = new Set(["`", "!", "[", "*", "_"]);

// Inline formatting over raw text. Every literal is escaped, so raw HTML in the
// markdown renders as visible text instead of being injected.
function renderInline(text: string, imageMeta?: ImageMeta): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    // No intra-word emphasis (snake_case, 2*3*4 stay literal).
    const prevWord = i > 0 && /[A-Za-z0-9]/.test(text[i - 1]);
    if (ch === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        out += `<code class="md-code" style="${CODE_STYLE}">${escapeHtml(text.slice(i + 1, end))}</code>`;
        i = end + 1;
        continue;
      }
    } else if (ch === "!" && text[i + 1] === "[") {
      const cb = text.indexOf("]", i + 2);
      const cp = cb > 0 ? text.indexOf(")", cb + 1) : -1;
      if (cb > i + 1 && text[cb + 1] === "(" && cp > cb + 2) {
        const alt = text.slice(i + 2, cb);
        const url = text.slice(cb + 2, cp).trim();
        if (/^https:\/\/\S+$/i.test(url)) {
          // Optional {w=320, align=center} suffix right after the closing paren.
          let w: number | undefined;
          let align = "center";
          const attr = /^\{([^}]*)\}/.exec(text.slice(cp + 1));
          if (attr) {
            for (const part of attr[1].split(",")) {
              const kv = /^\s*([a-z]+)\s*=\s*(\S+)\s*$/i.exec(part);
              if (!kv) continue;
              const k = kv[1].toLowerCase();
              if (k === "w" || k === "width") {
                const n = Number(kv[2]);
                if (Number.isFinite(n)) w = n;
              } else if (k === "align" && /^(left|center|right)$/i.test(kv[2])) {
                align = kv[2].toLowerCase();
              }
            }
          }
          out += imgTag(url, alt, { w, align }, imageMeta);
          i = cp + 1 + (attr ? attr[0].length : 0);
          continue;
        }
      }
    } else if (ch === "[") {
      const cb = text.indexOf("]", i + 1);
      const cp = cb > 0 ? text.indexOf(")", cb + 1) : -1;
      if (cb > i + 1 && text[cb + 1] === "(" && cp > cb + 2) {
        const label = text.slice(i + 1, cb);
        const url = text.slice(cb + 2, cp).trim();
        if (/^(https?:\/\/|mailto:)\S+$/i.test(url)) {
          out += `<a class="md-link" href="${escapeHtml(url)}" style="${LINK_STYLE}">${renderInline(label, imageMeta)}</a>`;
          i = cp + 1;
          continue;
        }
      }
    } else if ((ch === "*" || ch === "_") && text[i + 1] === ch && !prevWord) {
      const marker = ch + ch;
      const end = text.indexOf(marker, i + 2);
      if (end > i + 2 && !/\s/.test(text[i + 2]) && !/\s/.test(text[end - 1])) {
        out += `<strong>${renderInline(text.slice(i + 2, end), imageMeta)}</strong>`;
        i = end + 2;
        continue;
      }
    } else if ((ch === "*" || ch === "_") && !prevWord) {
      const end = text.indexOf(ch, i + 1);
      if (end > i + 1 && !/\s/.test(text[i + 1]) && !/\s/.test(text[end - 1])) {
        out += `<em>${renderInline(text.slice(i + 1, end), imageMeta)}</em>`;
        i = end + 1;
        continue;
      }
    }
    if (!INLINE_SPECIAL.has(ch)) {
      let j = i + 1;
      while (j < text.length && !INLINE_SPECIAL.has(text[j])) j++;
      out += escapeHtml(text.slice(i, j));
      i = j;
    } else {
      out += escapeHtml(ch);
      i++;
    }
  }
  return out;
}

export function renderMarkdown(md: string, imageMeta?: ImageMeta): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let i = 0;

  const flushPara = () => {
    if (para.length) {
      out.push(`<p style="${P_STYLE}">${para.map((l) => renderInline(l, imageMeta)).join("<br>")}</p>`);
      para = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*$/.test(line)) {
      flushPara();
      i++;
      continue;
    }

    if (/^\s*```/.test(line)) {
      flushPara();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      i++; // closing fence (or EOF)
      out.push(`<pre class="md-pre" style="${PRE_STYLE}"><code style="${PRE_CODE_STYLE}">${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      const level = Math.min(heading[1].length, 3);
      out.push(`<h${level} style="${H_STYLE[level]}">${renderInline(heading[2].trim(), imageMeta)}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      out.push(`<hr class="md-hr" style="${HR_STYLE}">`);
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      flushPara();
      const buf: string[] = [];
      while (i < lines.length) {
        const m = /^\s*>\s?(.*)$/.exec(lines[i]);
        if (!m) break;
        buf.push(m[1]);
        i++;
      }
      out.push(`<blockquote class="md-quote" style="${QUOTE_STYLE}">${buf.map((l) => renderInline(l, imageMeta)).join("<br>")}</blockquote>`);
      continue;
    }

    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const ordered = Boolean(ol);
      const marker = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      const items: string[] = [];
      while (i < lines.length) {
        const m = marker.exec(lines[i]);
        if (m) {
          items.push(m[1]);
          i++;
          continue;
        }
        if (items.length && /^\s+\S/.test(lines[i])) {
          items[items.length - 1] += " " + lines[i].trim();
          i++;
          continue;
        }
        break;
      }
      const tag = ordered ? "ol" : "ul";
      const style = ordered ? OL_STYLE : UL_STYLE;
      out.push(`<${tag} style="${style}">${items.map((it) => `<li style="${LI_STYLE}">${renderInline(it, imageMeta)}</li>`).join("")}</${tag}>`);
      continue;
    }

    para.push(line.trim());
    i++;
  }
  flushPara();
  return out.join("\n");
}
