# 01 — Security Rules (Effective Behavioral Approach)

**Document Version:** 1.0  
**Scope:** Application API (`server.js`), Database Adapters (`lib/db.js`, `lib/postgres.js`), Web Client (`public/app.js`, `public/website.html`), and Caregiver Shared Links (`/s/:token`).

---

## 1.1 What the System Accepts and Blocks

| Surface / Field | Accepted Input | Rejected / Blocked | Enforcement Location |
|---|---|---|---|
| **All SQL Queries** | Strictly parameterized placeholders (`?` in SQLite, `$1, $2…` in PostgreSQL) | Raw SQL interpolation (`' OR 1=1; DROP TABLE…`) | `server.js`, `lib/db.js`, `lib/postgres.js` |
| **Client & Staff Text Fields** | Plain UTF-8 text; escaped via `esc()` in HTML body and hex-escaped via `escJs()` in inline JS handlers | Script injection (`<script>`, `' );alert(1);//`, raw HTML in story icons) | `public/app.js`, `server.js` (`storyPage`) |
| **Authorization Units** | Positive integers `1` to `100,000` with non-empty CPT code (`97151–97156`) | Negative numbers (`-50`), zero (`0`), non-numeric strings (`HTTP 400`) | `POST /api/clients/:id/auths` |
| **Session Billing Units** | Calculated strictly server-side from active session duration (CMS 8-minute rule minus logged pauses) | Client-supplied unit overrides; re-signing an already signed note (`HTTP 409`) | `lib/generators.js`, `POST /api/sessions/:id/note/sign` |
| **Behavior Measurements** | Method-compatible numeric units validated against the clinical measurement spec | Incompatible unit/method pairs or combined dimensions in one numeric field (`HTTP 400`) | `POST /api/clients/:id/behaviors`, `POST /api/behaviors/:id/methods` |
| **AI Clinical Drafts** | Generated deterministically as `status = 'draft'` only | Sharing unapproved Social Stories or billing unapproved drafts (`HTTP 400`) | `POST /api/stories/:id/share`, `server.js` |
| **Static Assets** | Files resolved strictly inside `public/` | Path traversal (`../`), `/server.js`, `/package.json`, `/.env`, `/*.db` (`HTTP 404`) | `server.js` static handler |

---

## 1.2 Passwords, Secrets, and Keys

1. **Zero Hardcoded Secrets in Git:** `.env` and `.env.*` are excluded in `.gitignore`. Repository history contains zero `.env`, `.pem`, or `.key` files.
2. **Environment-Injected Production Secrets:** `DATABASE_URL` (Cloud SQL PostgreSQL with TLS), session HMAC signing secret, and clinic license signing keys are supplied exclusively through cloud runtime environment variables / Secret Manager.
3. **Password Hashing & Policy:** Passwords are salted and hashed server-side; `EBA_PRODUCTION_MODE=1` enforces 12+ character mixed-case passwords with numeric and symbol requirements (`lib/mfa.js`).
4. **Browser Isolation:** Zero private API keys, database credentials, or Firebase admin secrets are bundled in `public/`.
5. **Security HTTP Headers:** Every API response returns `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Cache-Control: no-store`, and `Strict-Transport-Security` (HSTS) over HTTPS. Shared caregiver links additionally set `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex, nofollow`.
6. **Sanitized Errors:** Internal stack traces are never serialized to HTTP responses.
