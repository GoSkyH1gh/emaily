// Email-safe template: inline styles only (many clients strip <style> and
// external CSS), no JS, no external assets, single column.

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

export function renderTemplate(opts: { appName: string; subject: string; contentHtml: string }): string {
  return `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f4f4f5;">
    <div style="max-width:560px;margin:24px auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:8px;padding:24px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
      <div style="font-size:12px;color:#71717a;margin-bottom:8px;">${escapeHtml(opts.appName)}</div>
      <h1 style="font-size:18px;margin:0 0 16px 0;">${escapeHtml(opts.subject)}</h1>
      <div style="font-size:14px;line-height:1.6;">${opts.contentHtml}</div>
    </div>
  </body>
</html>`;
}
