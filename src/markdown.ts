// Minimal markdown -> email-safe HTML renderer, no dependencies. Workers have
// no DOM (so no DOMPurify); instead we parse a practical subset and escape every
// literal ourselves. Raw HTML inside the markdown is escaped, never passed
// through — this is the "safe" rich format, unlike body.format "html".
//
// Supported: paragraphs (soft line breaks become <br>), ATX headings (#-###),
// bullet and numbered lists (one level, with indented continuation lines),
// blockquotes, fenced code blocks, ---, and inline `code`, **bold**, *italic*
// and [links](https://...) (http/https/mailto only).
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
const CODE_STYLE = `font-family:${MONO};font-size:12px;background:#eef0fa;padding:1px 4px;border-radius:4px;`;
const PRE_STYLE = "margin:0 0 12px 0;padding:10px 12px;background:#eef0fa;border-radius:6px;overflow-x:auto;";
const PRE_CODE_STYLE = `font-family:${MONO};font-size:12px;`;
const QUOTE_STYLE = "margin:0 0 12px 0;padding:2px 0 2px 14px;border-left:3px solid #c7cbe8;";
const HR_STYLE = "border:none;border-top:1px solid #c7cbe8;margin:0 0 12px 0;";

const INLINE_SPECIAL = new Set(["`", "[", "*", "_"]);

// Inline formatting over raw text. Every literal is escaped, so raw HTML in the
// markdown renders as visible text instead of being injected.
function renderInline(text: string): string {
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
    } else if (ch === "[") {
      const cb = text.indexOf("]", i + 1);
      const cp = cb > 0 ? text.indexOf(")", cb + 1) : -1;
      if (cb > i + 1 && text[cb + 1] === "(" && cp > cb + 2) {
        const label = text.slice(i + 1, cb);
        const url = text.slice(cb + 2, cp).trim();
        if (/^(https?:\/\/|mailto:)\S+$/i.test(url)) {
          out += `<a class="md-link" href="${escapeHtml(url)}" style="${LINK_STYLE}">${renderInline(label)}</a>`;
          i = cp + 1;
          continue;
        }
      }
    } else if ((ch === "*" || ch === "_") && text[i + 1] === ch && !prevWord) {
      const marker = ch + ch;
      const end = text.indexOf(marker, i + 2);
      if (end > i + 2 && !/\s/.test(text[i + 2]) && !/\s/.test(text[end - 1])) {
        out += `<strong>${renderInline(text.slice(i + 2, end))}</strong>`;
        i = end + 2;
        continue;
      }
    } else if ((ch === "*" || ch === "_") && !prevWord) {
      const end = text.indexOf(ch, i + 1);
      if (end > i + 1 && !/\s/.test(text[i + 1]) && !/\s/.test(text[end - 1])) {
        out += `<em>${renderInline(text.slice(i + 1, end))}</em>`;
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

export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let i = 0;

  const flushPara = () => {
    if (para.length) {
      out.push(`<p style="${P_STYLE}">${para.map(renderInline).join("<br>")}</p>`);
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
      out.push(`<h${level} style="${H_STYLE[level]}">${renderInline(heading[2].trim())}</h${level}>`);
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
      out.push(`<blockquote class="md-quote" style="${QUOTE_STYLE}">${buf.map(renderInline).join("<br>")}</blockquote>`);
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
      out.push(`<${tag} style="${style}">${items.map((it) => `<li style="${LI_STYLE}">${renderInline(it)}</li>`).join("")}</${tag}>`);
      continue;
    }

    para.push(line.trim());
    i++;
  }
  flushPara();
  return out.join("\n");
}
