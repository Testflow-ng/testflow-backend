# Observability, analytics and operations

## Product analytics

- Model: `ProductEvent` (append-only, 400-day TTL). Ids and small sanitized
  properties only. No email, name, answers, tokens or free text.
- Client ingestion: `POST /api/events` with `{ events: [...] }` (max 20 per
  batch, allow-listed names, guests allowed, signed-in user attached
  server-side). Frontend tracker: `src/utils/analytics.js` in the frontend repo.
- Server events are emitted where the thing happens: register, login, exam
  start/submit, student checkout start, payment verified, subscription verified.
- Admin funnel: `GET /api/admin/command/funnel?days=30` (admin only) returns
  per-step events, unique actors and conversion, plus event counts.
  Default steps: page_view, register_started, register_completed,
  exam_started, exam_submitted, checkout_started, payment_verified.

## Error tracking

- Always on, no account needed: every 5xx and reported client error is counted
  by fingerprint in `ErrorEvent` (180-day TTL) and logged as structured JSON.
  Admin read: `GET /api/admin/command/errors?limit=50&source=server|client`.
- Optional Sentry: set `SENTRY_DSN` in Render env and the same events are
  forwarded to Sentry with release = `RELEASE_SHA` or Render's git commit.
  No SDK dependency is used. Without a DSN nothing is sent anywhere.
- `ERROR_TRACKING_ENABLED=false` disables capture (not recommended).

## Health

- `GET /health` liveness (no DB touch). Keep Render's health check here.
- `GET /health/deep` and `GET /ready` readiness: bounded Mongo ping, memory,
  release, Sentry configured flag. Point external uptime monitoring here.
  Returns 503 when Mongo is unreachable.

## Logs

Production logs are one JSON object per line (`ts`, `level`, `msg`, fields).
HTTP requests log method, path (no query string), status, ms and request id.
Share tokens and query strings are never logged.

## Database guards

- Pool/timeouts via env with safe defaults: `MONGO_MAX_POOL_SIZE` (20),
  `MONGO_MIN_POOL_SIZE` (2), `MONGO_SERVER_SELECTION_TIMEOUT_MS` (8000),
  `MONGO_SOCKET_TIMEOUT_MS` (45000), `MONGO_QUERY_TIMEOUT_MS` (15000, global
  maxTimeMS ceiling; explicit per-query values win).
- List endpoints clamp page/limit; search text is regex-escaped; the results
  CSV export streams by cursor with formula neutralization.

## Paystack fees

Captured at verification from `data.fees` on every stream:
`StudentPurchase.providerFeeKobo`, `SubscriptionPayment.providerFeeKobo`,
`AdPayment.providerFeeKobo`, `OrgPayment.paystackFeeKobo`.
Null/0 on rows settled before capture existed. Command Centre finance reports
`providerFeeKobo`, `providerFeeKnownCount` vs `paidCount`, and
`platformRevenueNetOfCapturedFeesKobo` (exact only when every paid row has a
captured fee).

## Backup drill and load test

- `npm run backup:drill -- --source <uri> --target <disposable-uri> --out /tmp/backup.json`
  Export, restore into a disposable target, verify counts. Target must be
  local with drill/test/scratch in the db name unless explicitly overridden.
  See `docs/backup-restore-drill.md` for the full paired DB+R2 procedure.
- `npm run load:test -- --base http://127.0.0.1:5001 --requests 200 --concurrency 10`
  Refuses non-local hosts unless `--allow-production` is passed deliberately.

## Render env checklist (Daniel)

Set/confirm in Render (values stay in Render, never in git):

- `CSRF_TOKEN_MODE=enforce` (already the production default in code; set it
  explicitly so a future default change cannot silently weaken it)
- `SENTRY_DSN` (optional, only if a Sentry project is created)
- `RELEASE_SHA` (optional; Render's `RENDER_GIT_COMMIT` is used automatically)
- Mongo pool/timeout vars above (optional; defaults are safe)
- Confirm health check path is `/health`, auto-deploy branch is `main`
