# emaily

emaily gives all your apps and projects one endpoint that emails you. Each app gets a UUID key and sends with a single POST; the Worker delivers the message to your verified address through Cloudflare Email Sending. Every email also gets a generated pixel header in the app's color, so alerts look like product emails instead of cron output. On the Workers Free plan this costs nothing beyond the domain.

## What the emails look like

![disk usage alert from the monitor app](assets/main.png)

Each app has its own core color, random or set at creation. Every email varies the grain, the dissolve edge and the stray pixels around that color:

<table border="0" cellpadding="8" cellspacing="0">
<tr>
<td><img src="assets/variant-1.png" alt="certificate warning from the certwatch app" width="290"></td>
<td><img src="assets/variant-2.png" alt="backup report from the backup app" width="290"></td>
</tr>
</table>

The header is generated per email from seeded noise and rendered as a table of colored cells. No images, no external assets, about 65 KB per email.

## Setup

1. Add a domain to Cloudflare and onboard it under Email Service, then Email Sending. Cloudflare adds the SPF, DKIM and DMARC records for you.
2. Add your personal address under Email Routing, Destination Addresses, and click the link in the verification email.
3. Run `npx wrangler d1 create emaily`, paste the database id into `wrangler.toml`, then run `npm run db:migrate`.
4. Set 3 secrets: `npx wrangler secret put ADMIN_SECRET`, then the same for `FROM_ADDRESS` and `TO_ADDRESS`.
5. Run `npx wrangler deploy`.

## Sending

Create an app. The response contains the key once:

```sh
curl -X POST https://emaily.<subdomain>.workers.dev/admin/apps \
  -H "Authorization: Bearer $ADMIN_SECRET" \
  -H 'content-type: application/json' \
  -d '{"name": "monitor", "color": "#3b82f6"}'
```

Send an email:

```sh
curl -X POST https://emaily.<subdomain>.workers.dev/v1/send \
  -H "Authorization: Bearer $APP_KEY" \
  -H 'content-type: application/json' \
  -d '{"subject": "Disk usage above 90%", "body": {"format": "markdown", "content": "- db-1 is at 91%\n- db-2 is at 88%"}, "idempotency_key": "check-1042"}'
```

The fields are `subject` (the title, prefixed with the app name), `body` (the message), and an optional `idempotency_key`. Retrying with the same key returns the original send.

`body` is an object:

- `format`: `text`, `html`, `markdown`, or `raw_html`
  - `text` — plain text, HTML-escaped before rendering
  - `html` — your HTML, embedded in the template as-is (unsanitized; only send what you trust)
  - `markdown` — rendered server-side to email-safe, inline-styled HTML with raw HTML escaped. Supports headings, paragraphs, bullet/numbered lists, blockquotes, fenced code blocks, `---`, and inline `code`, **bold**, *italic*, [links](https://example.com), and images `![alt](https://…){w=320, align=center}` (https only). Images render as block `<img>` tags, centered by default, width = min(natural width, 440 px column) unless `{w=N}` overrides (clamped to 440), `{align=left|center|right}` moves them. In the plain-text part an image becomes `alt (url)`
  - `raw_html` — `content` is sent as the entire message, bypassing the template
- `content` — the message (required, non-empty, at most 5 MB)
- `text` — optional plain-text part. Defaults to `content` for `text`/`markdown`, or to the tags stripped from `content` for `html`/`raw_html`
- `images` — optional array of inline images, `{"key": "chart", "data": "<base64>", "type": "image/png"?}` (1–4 entries, at most 1.5 MB decoded each, PNG/JPEG/GIF only). Use `{{img:chart}}` in `content`; it is replaced with the stored image URL before sending, so the image and the email are accepted atomically. Every key must be used and every placeholder must have a key, otherwise the send is rejected with `unused_image_key` / `unknown_image_key`

## Images in the body

Images are stored as blobs in D1 and served from the Worker itself at `GET /img/:id` (public — the UUID is the capability — with `cache-control: immutable`, so Gmail's proxy and the Cloudflare edge fetch each image once). Remote images don't count toward Gmail's ~102 KB HTML clipping limit, only the small `<img>` tag does.

Atomic, single request:

```sh
curl -X POST https://emaily.<subdomain>.workers.dev/v1/send \
  -H "Authorization: Bearer $APP_KEY" \
  -H 'content-type: application/json' \
  -d '{"subject": "Weekly signups", "body": {"format": "markdown", "content": "## This week\n\n![signups]({{img:chart}})\n\nUp 12%", "images": [{"key": "chart", "data": "iVBORw0KGgo…"}]}}'
```

Or upload first, embed the returned URL later (a send that references an unknown or foreign `/img/:id` is rejected with `unknown_image_reference`, so an email never goes out with a broken image):

```sh
curl -X POST https://emaily.<subdomain>.workers.dev/v1/images \
  -H "Authorization: Bearer $APP_KEY" \
  -H 'content-type: image/png' \
  --data-binary @chart.png
# -> {"id": "…", "url": "https://emaily.<subdomain>.workers.dev/img/…", "type": "image/png", "bytes": …, "sha256": "…", "width": 880, "height": 440}
```

Images are validated on upload (magic bytes plus PNG chunk CRC walk — corrupted files are rejected with 400), and their natural pixel dimensions are read from the header and stored, so markdown can auto-size them. Once a send referencing an image is accepted, the image is marked referenced and kept forever, so old emails keep rendering; images that were uploaded but never sent are deleted by the nightly cron after `IMAGE_ORPHAN_GRACE_DAYS` (default 7). Render charts at ~880 px wide (2x the 440 px content column), PNG, target ≤ 500 KB per image — D1 rows cap at 2 MB.

Every format except `raw_html` is wrapped in the app's branded template.

The response is `{"id", "status", "messageId"}`. The `messageId` shows up in the Email Sending activity log in the dashboard.

## Admin endpoints

All take `Authorization: Bearer $ADMIN_SECRET`:

- `GET /admin/apps` lists apps (id, name, hue, disabled)
- `GET /admin/apps/:id/key` shows a key again
- `POST /admin/apps/:id/rotate` issues a new key and kills the old one
- `PATCH /admin/apps/:id` edits the name or color (`{"color": "#0ea5e9"}`, a hue number, or null for name-derived)
- `DELETE /admin/apps/:id` disables an app
- `GET /admin/sends` lists recent sends

## Notes

- The Free plan sends only to verified destination addresses. That is the intended use.
- Per-app cap: 100 sends per rolling 24 hours, configurable with `RATE_LIMIT_PER_APP_PER_DAY`.
- Keys are stored as SHA-256 hashes, plus an AES-GCM encrypted copy that only the admin secret can decrypt.
- `GET /health` reports whether the secrets and database are wired up.
