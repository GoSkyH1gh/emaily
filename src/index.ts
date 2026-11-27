import { renderTemplate, escapeHtml, stripTags, hexToHue } from "./mail";
import { renderMarkdown } from "./markdown";
import { encryptKey, decryptKey } from "./keys";

export interface Env {
  EMAIL: SendEmail;
  DB: D1Database;
  // Set via `wrangler secret put` in production, .dev.vars locally.
  FROM_ADDRESS?: string;
  TO_ADDRESS?: string;
  ADMIN_SECRET?: string;
  RATE_LIMIT_PER_APP_PER_DAY?: string;
  RETENTION_DAYS?: string;
}

interface AppRow {
  id: string;
  name: string;
  hue: number | null;
  created_at: number;
  disabled: number;
}

interface SendRow {
  id: string;
  app_id: string;
  idempotency_key: string | null;
  subject: string;
  status: string;
  message_id: string | null;
  error: string | null;
  created_at: number;
}

// Limits from the Email Service docs; keep well under the 25 MiB message cap.
const MAX_SUBJECT_CHARS = 998;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_IDEMPOTENCY_KEY_CHARS = 128;

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" && request.method === "GET") {
        return json({ ok: true, service: "emaily" });
      }
      if (url.pathname === "/health" && request.method === "GET") {
        const secrets = Boolean(env.ADMIN_SECRET && env.FROM_ADDRESS && env.TO_ADDRESS);
        let db: string = "ok";
        try {
          await env.DB.prepare("SELECT 1 FROM apps LIMIT 1").first();
        } catch (err) {
          db = `error: ${(err as Error).message}`;
        }
        return json({ ok: secrets && db === "ok", secrets, db });
      }
      if (url.pathname === "/v1/send" && request.method === "POST") {
        return await handleSend(request, env);
      }
      if (url.pathname.startsWith("/admin/")) {
        return await handleAdmin(request, env, url);
      }
      return json({ error: "not_found" }, 404);
    } catch (err) {
      console.error("unhandled error", err);
      return json({ error: "internal_error", detail: (err as Error)?.message ?? String(err) }, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const retentionDays = Number(env.RETENTION_DAYS ?? "30");
    const cutoff = nowSeconds() - retentionDays * 86400;
    const result = await env.DB.prepare("DELETE FROM sends WHERE created_at < ?")
      .bind(cutoff)
      .run();
    console.log(`pruned ${result.meta.changes} sends older than ${retentionDays} days`);
  },
} satisfies ExportedHandler<Env>;

async function handleSend(request: Request, env: Env): Promise<Response> {
  const from = env.FROM_ADDRESS;
  const to = env.TO_ADDRESS;
  if (!from || !to) {
    return json({ error: "server misconfigured: FROM_ADDRESS/TO_ADDRESS secrets are not set" }, 500);
  }

  const token = bearerToken(request);
  if (!token) return json({ error: "missing bearer token" }, 401);

  // Only the hash of the app key is stored; lookup is by hash.
  const keyHash = await sha256Hex(token);
  const app = await env.DB.prepare(
    "SELECT id, name, hue, created_at, disabled FROM apps WHERE key_hash = ?"
  )
    .bind(keyHash)
    .first<AppRow>();
  if (!app || app.disabled) return json({ error: "invalid or disabled app key" }, 401);

  let payload: Record<string, unknown>;
  try {
    payload = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }

  const subject = typeof payload.subject === "string" ? payload.subject : "";
  const idempotencyKey =
    typeof payload.idempotency_key === "string"
      ? payload.idempotency_key.slice(0, MAX_IDEMPOTENCY_KEY_CHARS)
      : null;

  // The message body: { format, content, text? }. format "raw_html" sends
  // content as the whole message, unwrapped; every other format is wrapped in
  // the template from src/mail.ts. body.text overrides the derived plain-text
  // part. markdown is rendered server-side to safe, inline-styled HTML (see
  // src/markdown.ts); html is embedded as-is, unsanitized.
  const bodyField = payload.body;
  if (!bodyField || typeof bodyField !== "object" || Array.isArray(bodyField)) {
    return json({ error: "body is required: { format, content, text? }" }, 400);
  }
  const bodyObj = bodyField as Record<string, unknown>;
  const format = bodyObj.format as string | undefined;
  if (format !== "text" && format !== "html" && format !== "markdown" && format !== "raw_html") {
    return json({ error: "body.format must be one of: text, html, markdown, raw_html" }, 400);
  }
  const content = bodyObj.content;
  if (typeof content !== "string" || !content.trim()) {
    return json({ error: "body.content is required and must be a non-empty string" }, 400);
  }
  const bodyText = bodyObj.text;
  if (bodyText !== undefined && typeof bodyText !== "string") {
    return json({ error: "body.text must be a string when provided" }, 400);
  }

  if (!subject || subject.length > MAX_SUBJECT_CHARS) {
    return json({ error: `subject is required and must be <= ${MAX_SUBJECT_CHARS} chars` }, 400);
  }
  const bodyBytes = new TextEncoder().encode(content + (bodyText ?? "")).length;
  if (bodyBytes > MAX_BODY_BYTES) return json({ error: "body too large" }, 413);

  // Idempotency: replaying the same key returns the original send.
  if (idempotencyKey) {
    const existing = await env.DB.prepare(
      "SELECT id, status, message_id, error FROM sends WHERE app_id = ? AND idempotency_key = ?"
    )
      .bind(app.id, idempotencyKey)
      .first<SendRow>();
    if (existing) {
      return json(
        { id: existing.id, status: existing.status, messageId: existing.message_id, error: existing.error },
        existing.status === "sent" ? 200 : 202
      );
    }
  }

  // Per-app rolling 24h cap (reads are cheap on the D1 free tier).
  const limit = Number(env.RATE_LIMIT_PER_APP_PER_DAY ?? "100");
  const dayAgo = nowSeconds() - 86400;
  const countRow = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM sends WHERE app_id = ? AND created_at > ?"
  )
    .bind(app.id, dayAgo)
    .first<{ count: number }>();
  if ((countRow?.count ?? 0) >= limit) return json({ error: "rate_limit_exceeded", limit }, 429);

  // Reserve the idempotency key before sending; the UNIQUE constraint dedupes races.
  const sendId = crypto.randomUUID();
  try {
    await env.DB.prepare(
      "INSERT INTO sends (id, app_id, idempotency_key, subject, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)"
    )
      .bind(sendId, app.id, idempotencyKey, subject, nowSeconds())
      .run();
  } catch (err) {
    if (idempotencyKey && String((err as Error).message ?? "").includes("UNIQUE")) {
      const existing = await env.DB.prepare(
        "SELECT id, status, message_id, error FROM sends WHERE app_id = ? AND idempotency_key = ?"
      )
        .bind(app.id, idempotencyKey)
        .first<SendRow>();
      if (existing) {
        return json(
          { id: existing.id, status: existing.status, messageId: existing.message_id, error: existing.error },
          200
        );
      }
    }
    throw err;
  }

  // from/to are fixed server-side: callers can never choose the recipient or
  // sender. (The only recipient ever used is the TO_ADDRESS secret.)
  let htmlPart: string;
  let textPart: string;
  if (format === "raw_html") {
    htmlPart = content;
    textPart = bodyText ?? stripTags(content);
  } else {
    const contentHtml =
      format === "markdown" ? renderMarkdown(content) : format === "html" ? content : escapeHtml(content);
    htmlPart = renderTemplate({ appName: app.name, subject, contentHtml, salt: sendId, hue: app.hue });
    // For text/markdown the raw content doubles as the plain-text part; for html
    // the tags are stripped from it.
    textPart = bodyText ?? (format === "html" ? stripTags(content) : content);
  }

  try {
    const result = await env.EMAIL.send({
      from,
      to,
      subject: `[${app.name}] ${subject}`,
      text: textPart,
      html: htmlPart,
    });
    await env.DB.prepare("UPDATE sends SET status = 'sent', message_id = ? WHERE id = ?")
      .bind(result.messageId, sendId)
      .run();
    return json({ id: sendId, status: "sent", messageId: result.messageId }, 200);
  } catch (err) {
    const e = err as Error & { code?: string };
    const code = e.code ?? "E_INTERNAL";
    await env.DB.prepare("UPDATE sends SET status = 'error', error = ? WHERE id = ?")
      .bind(`${code}: ${e.message ?? err}`, sendId)
      .run();
    const status =
      code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED"
        ? 429
        : code === "E_VALIDATION_ERROR" || code === "E_TOO_MANY_RECIPIENTS" || code === "E_CONTENT_TOO_LARGE"
          ? 400
          : 502; // config/domain errors (E_SENDER_*, E_RECIPIENT_*) land here
    return json({ id: sendId, status: "error", error: code }, status);
  }
}

async function handleAdmin(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.ADMIN_SECRET) return json({ error: "admin not configured (set ADMIN_SECRET)" }, 500);
  const token = bearerToken(request);
  if (!token || (await sha256Hex(token)) !== (await sha256Hex(env.ADMIN_SECRET))) {
    return json({ error: "unauthorized" }, 401);
  }

  const parts = url.pathname.split("/").filter(Boolean); // ["admin", "apps" | "sends", ...]

  if (parts[1] === "apps" && parts.length === 2 && request.method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT id, name, hue, created_at, disabled FROM apps ORDER BY created_at DESC"
    ).all<AppRow>();
    return json({ apps: results });
  }

  if (parts[1] === "apps" && request.method === "POST" && parts.length === 2) {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return json({ error: "invalid JSON body" }, 400);
    }
    const name = typeof body.name === "string" ? body.name.slice(0, 64) : "";
    if (!name) return json({ error: "name is required" }, 400);

    // Optional color: "#rrggbb" hex or a hue number 0-359. Omitted -> random hue;
    // the palette constraints in src/mail.ts (sat 55-75, lightness 64->91 with
    // wash-to-white) keep any hue decent-looking.
    let hue: number | null = null;
    if (body.color === undefined || body.color === null) {
      hue = crypto.getRandomValues(new Uint32Array(1))[0] % 360;
    } else if (typeof body.color === "number" && Number.isFinite(body.color)) {
      hue = ((Math.round(body.color) % 360) + 360) % 360;
    } else if (typeof body.color === "string") {
      const h = hexToHue(body.color);
      if (h === null) return json({ error: "color must be #rgb/#rrggbb hex or a hue 0-359 (non-grey)" }, 400);
      hue = h;
    } else {
      return json({ error: "color must be #rgb/#rrggbb hex or a hue 0-359" }, 400);
    }

    const id = crypto.randomUUID();
    const key = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO apps (id, name, hue, key_hash, key_enc, created_at, disabled) VALUES (?, ?, ?, ?, ?, ?, 0)")
      .bind(id, name, hue, await sha256Hex(key), await encryptKey(key, env.ADMIN_SECRET as string), nowSeconds())
      .run();
    // Returned here and viewable later via GET /admin/apps/:id/key; at rest the
    // key is only stored encrypted (see key_enc / src/keys.ts).
    return json({ id, name, hue, key }, 201);
  }

  if (parts[1] === "apps" && parts.length === 3) {
    const id = parts[2];
    if (request.method === "DELETE") {
      const result = await env.DB.prepare("UPDATE apps SET disabled = 1 WHERE id = ?")
        .bind(id)
        .run();
      if (result.meta.changes === 0) return json({ error: "app not found" }, 404);
      return json({ id, disabled: true });
    }
    if (request.method === "PATCH") {
      // Edit name and/or color: PATCH /admin/apps/:id {"name"?: string, "color"?: "#hex"|0-359|null}
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      const sets: string[] = [];
      const vals: unknown[] = [];
      if (typeof body.name === "string") {
        const name = body.name.slice(0, 64);
        if (!name) return json({ error: "name must be non-empty" }, 400);
        sets.push("name = ?"); vals.push(name);
      }
      if ("color" in body) {
        if (body.color === null) {
          sets.push("hue = NULL"); // back to name-derived
        } else if (typeof body.color === "number" && Number.isFinite(body.color)) {
          sets.push("hue = ?"); vals.push(((Math.round(body.color as number) % 360) + 360) % 360);
        } else if (typeof body.color === "string") {
          const h = hexToHue(body.color);
          if (h === null) return json({ error: "color must be #rgb/#rrggbb hex or a hue 0-359 (non-grey)" }, 400);
          sets.push("hue = ?"); vals.push(h);
        } else {
          return json({ error: "color must be #rgb/#rrggbb hex, a hue 0-359, or null" }, 400);
        }
      }
      if (sets.length === 0) return json({ error: "nothing to update (name and/or color)" }, 400);
      vals.push(id);
      const result = await env.DB.prepare(`UPDATE apps SET ${sets.join(", ")} WHERE id = ?`).bind(...vals).run();
      if (result.meta.changes === 0) return json({ error: "app not found" }, 404);
      const row = await env.DB.prepare("SELECT id, name, hue, disabled FROM apps WHERE id = ?").bind(id).first<AppRow>();
      return json({ app: row });
    }
  }

  if (parts[1] === "apps" && parts.length === 4 && parts[3] === "enable" && request.method === "POST") {
    const result = await env.DB.prepare("UPDATE apps SET disabled = 0 WHERE id = ?")
      .bind(parts[2])
      .run();
    if (result.meta.changes === 0) return json({ error: "app not found" }, 404);
    return json({ id: parts[2], disabled: false });
  }

  // View an app's key again (decrypted with ADMIN_SECRET).
  if (parts[1] === "apps" && parts.length === 4 && parts[3] === "key" && request.method === "GET") {
    const row = await env.DB.prepare("SELECT key_enc FROM apps WHERE id = ?")
      .bind(parts[2])
      .first<{ key_enc: string | null }>();
    if (!row) return json({ error: "app not found" }, 404);
    if (!row.key_enc) {
      return json({ error: "no stored key for this app (created before key storage); rotate it: POST /admin/apps/" + parts[2] + "/rotate" }, 409);
    }
    try {
      return json({ id: parts[2], key: await decryptKey(row.key_enc, env.ADMIN_SECRET as string) });
    } catch {
      return json({ error: "could not decrypt stored key (ADMIN_SECRET changed since it was stored?); rotate instead" }, 409);
    }
  }

  // Issue a fresh key for an app; the old key stops working immediately.
  if (parts[1] === "apps" && parts.length === 4 && parts[3] === "rotate" && request.method === "POST") {
    const newKey = crypto.randomUUID();
    const result = await env.DB.prepare("UPDATE apps SET key_hash = ?, key_enc = ? WHERE id = ?")
      .bind(await sha256Hex(newKey), await encryptKey(newKey, env.ADMIN_SECRET as string), parts[2])
      .run();
    if (result.meta.changes === 0) return json({ error: "app not found" }, 404);
    return json({ id: parts[2], key: newKey });
  }

  if (parts[1] === "sends" && request.method === "GET") {
    const limit = Math.min(Number(url.searchParams.get("limit") ?? "50"), 200);
    const appId = url.searchParams.get("app_id");
    const stmt = appId
      ? env.DB.prepare(
          "SELECT s.id, s.subject, s.status, s.message_id, s.error, s.created_at, a.name AS app_name FROM sends s JOIN apps a ON a.id = s.app_id WHERE s.app_id = ? ORDER BY s.created_at DESC LIMIT ?"
        ).bind(appId, limit)
      : env.DB.prepare(
          "SELECT s.id, s.subject, s.status, s.message_id, s.error, s.created_at, a.name AS app_name FROM sends s JOIN apps a ON a.id = s.app_id ORDER BY s.created_at DESC LIMIT ?"
        ).bind(limit);
    const { results } = await stmt.all();
    return json({ sends: results });
  }

  return json({ error: "not_found" }, 404);
}
