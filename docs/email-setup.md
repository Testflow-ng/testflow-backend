# Email setup (Resend on Render)

How TestFlow sends transactional email, what must be configured outside the
code, and what happens when sending fails. Written 2026-12-26; provider and
host limits change, so re-check the linked sources before relying on them.

## How it works today

All mail goes through `src/services/email.service.js`:

- **Provider order:** Resend (HTTPS API, `resend` SDK) if `RESEND_API_KEY` is
  set, otherwise SMTP via nodemailer if `SMTP_HOST` + `SMTP_PORT` are set,
  otherwise nothing.
- **Sender:** `EMAIL_FROM`, defaulting to `Testflow <hello@testflow.com.ng>`.
  Organisation ("Everybody") mail keeps that same address and swaps only the
  display name to the organisation's, with `Reply-To` set to the
  organisation's contact email. So exactly one sending domain has to be
  authenticated, whatever organisations send.
- **What is sent:** password reset, email verification (currently not sent on
  registration; accounts are created verified), payment receipts, subscription
  expiry reminders, student announcements, organisation invitations, student
  setup links, organisation announcements, plan-change and withdrawal notices.
- **Links and logo:** links are built from `CLIENT_URL`; the logo is loaded
  from `${EMAIL_ASSET_URL || CLIENT_URL}/brand/logo-email.png`, so that URL
  must be publicly reachable or emails show a broken image.
- **Config checks:** `EMAIL_FROM` must parse as `Name <user@domain>` or the
  process refuses to boot. At boot, missing provider, half-configured SMTP,
  a non-`testflow.com.ng` sender domain, an SMTP-only production setup and a
  localhost `CLIENT_URL` in production are logged as `[email] CONFIG
  ERROR/WARNING` (see `src/config/emailConfig.js`). Boot does not stop for a
  missing provider: the API keeps serving, but every send then throws in
  production instead of silently pretending to succeed.
- **Diagnostics (super admin only):**
  - `GET /api/admin/email/status` — dry-run config report. Sends nothing,
    never returns secret values, only whether they are present.
  - `POST /api/admin/email/test` — sends one test message to the requesting
    super admin's own account email. There is no way to choose a recipient
    (a `to` in the body is ignored) and sends are limited to one per minute
    per admin.

## Render free plan reality

Two facts shape the setup:

1. **SMTP does not work on Render free web services.** Outbound traffic on
   ports 25, 465 and 587 is blocked on free web services, and port 25 is
   blocked on every Render service. Render's own guidance is that free web
   services must use an email provider's REST/HTTPS API. That is why Resend
   is the production path and the SMTP fallback is only for local or
   self-hosted runs. A blocked SMTP connection typically hangs until it
   times out, which looks like a credentials or provider problem.
2. **Free web services spin down after 15 minutes without inbound traffic**
   and spin back up on the next request, so the first request after idle is
   slow (cold start). For email this means: a password-reset request that
   wakes the service is slow to answer, but once awake the Resend HTTPS call
   itself is unaffected. It also means nothing in-process runs while the
   service sleeps, so do not rely on in-process timers for scheduled mail
   (expiry reminders need an external trigger that wakes the service, or a
   paid instance).

Sources (checked 2026-12-26):

- Render, Deploy for free: <https://render.com/docs/free>
- Render, Outbound connection limits (blocked SMTP ports):
  <https://render.com/docs/outbound-connections>
- Render changelog, free web services and SMTP ports (Sep 2025):
  <https://render.com/changelog/free-web-services-will-no-longer-allow-outbound-traffic-to-smtp-ports>

## Resend domain verification for testflow.com.ng

Resend will only send from a domain verified in the Resend account, and the
`EMAIL_FROM` domain must match that verified domain exactly, or sends are
rejected (a 403 domain mismatch in the Resend logs). Resend recommends
sending from a subdomain (for example `mail.testflow.com.ng`) to isolate
sending reputation from the root domain. The code currently defaults to
`hello@testflow.com.ng` on the root domain. Either is fine technically:
verify the root domain and keep the default, or verify a subdomain and set
`EMAIL_FROM=Testflow <hello@mail.testflow.com.ng>`. Pick one and make the
verified domain and `EMAIL_FROM` agree.

Steps:

1. In the Resend dashboard, open **Domains → Add Domain**, enter the domain
   (`testflow.com.ng` or the chosen subdomain) and pick a region.
2. Open the domain's **Records** tab. Publish every record it shows at the
   DNS host for `testflow.com.ng`, copying values exactly. The classic set
   is:

   | Purpose | Type | Name (host) | Value |
   | --- | --- | --- | --- |
   | DKIM | TXT | `resend._domainkey` | `p=<public key from the Resend dashboard>` |
   | SPF | TXT | `send` | `v=spf1 include:amazonses.com ~all` |
   | Bounce/complaint feedback (SPF return path) | MX | `send` | `feedback-smtp.<region>.amazonses.com`, priority `10` |

   Notes:
   - Names above are relative to the verified domain. If the verified domain
     is a subdomain, the relative names gain that subdomain (for example
     `send.mail` and `resend._domainkey.mail` when verifying
     `mail.testflow.com.ng`). Most DNS hosts want the relative name only;
     do not paste the full domain into the name field if the host appends it.
   - Newer Resend domains may show CNAME records instead of the TXT/MX pair.
     Publish whatever the dashboard shows; if a CNAME is shown, set it to
     DNS-only (no proxying, e.g. Cloudflare grey cloud) or verification
     will not complete.
   - The DKIM value is unique to the account/domain and case-sensitive.
     Never invent or reuse a value from an example.
   - Do not overwrite existing records blindly. If `send` or
     `resend._domainkey` already exist, or another service already sends
     from this domain, reconcile first. In particular there must be only
     one SPF TXT record per name and only one DMARC record per domain;
     merge, do not duplicate.
   - These records do not change where inbound mail for
     `hello@testflow.com.ng` is delivered; the MX record is on the `send`
     subdomain, not the root. Do not touch the root MX records unless the
     mailbox setup is intentionally changing.
3. Click **Verify DNS Records** in Resend. Verification often completes
   within about 15 minutes but DNS can take up to 72 hours to propagate.
4. Add DMARC (Resend does not create this for you). One TXT record at
   `_dmarc` on the root domain, starting in monitor mode:

   ```text
   v=DMARC1; p=none; rua=mailto:dmarc@testflow.com.ng;
   ```

   The `rua` address must be a real mailbox someone reads; aggregate
   reports arrive there as XML attachments. If a DMARC record already
   exists, edit that one instead of adding a second. After reports show
   legitimate mail passing SPF/DKIM alignment, tighten in steps:
   `p=none` → `p=quarantine` → `p=reject`. Do not jump straight to
   `reject`: any other service sending as `testflow.com.ng` that is not
   authenticated will start losing mail.
5. Create a Resend API key (sending access is enough) and put it in the
   host's environment, never in git.

Sources (checked 2026-12-26):

- Resend, Managing domains (SPF/DKIM records, verification):
  <https://resend.com/docs/dashboard/domains/manage-domains>
- Resend, Implementing DMARC: <https://resend.com/docs/dashboard/domains/dmarc>
- Resend, Cloudflare DNS guide (record shapes, DNS-only CNAMEs):
  <https://resend.com/docs/guides/dns/cloudflare>

## Environment variables on Render

Set these on the backend web service (Dashboard → service → Environment),
then redeploy/restart so the process picks them up:

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `RESEND_API_KEY` | The Resend API key (`re_...`). Secret; host env only. |
| `EMAIL_FROM` | `Testflow <hello@testflow.com.ng>` (or the verified subdomain address) |
| `CLIENT_URL` | The public web app origin, e.g. `https://www.testflow.com.ng` (no trailing slash). Email links are built from this. |
| `EMAIL_ASSET_URL` | Optional. Only if `/brand/logo-email.png` is served from a different origin than `CLIENT_URL`. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | Leave unset on Render. SMTP is blocked on the free plan, and Resend takes precedence anyway. |

## Verifying it works

1. After deploy, check the boot logs: no `[email] CONFIG ERROR` lines.
2. As a super admin, call `GET /api/admin/email/status`. Expect
   `provider: "resend"`, `configured: true`, empty `errors`, and a
   `fromDomain` matching the verified domain.
3. Call `POST /api/admin/email/test` and confirm the message arrives at the
   admin's own inbox (check spam too). Open the message headers ("Show
   original" in Gmail) and confirm `spf=pass`, `dkim=pass`, `dmarc=pass`.
4. Confirm the send appears in the Resend dashboard logs with the expected
   from address.
5. Trigger a real password reset for a test account and confirm the link
   points at the production `CLIENT_URL` and works.

## Failure handling today, and the gaps

There is **no queue, outbox or retry**. Each send is one synchronous
Resend/SMTP call made from the request or a background promise; if it fails,
the failure is logged and the email is gone unless the caller retries.
Resend API errors and SMTP errors throw; with no provider configured, sends
throw in production and are logged as a preview in development. Token-bearing
links are never written to logs.

Per caller:

- **Password reset:** fire-and-forget so response timing cannot reveal
  whether an account exists. A failed send is logged; the user can simply
  request another reset. Acceptable, but invisible unless logs are watched.
- **Payment receipt, plan change, withdrawal, organisation invitation and
  student setup:** failures are caught and logged; the underlying action
  (payment, withdrawal, membership) is not rolled back. A lost setup or
  invitation email means re-inviting/re-adding; there is no automatic resend.
- **Expiry reminders:** only marked sent after a successful send, so a
  failure is retried on the next reminder run. This is the one flow with
  effective retry.
- **Announcements (student and organisation):** sent one recipient at a
  time in a loop, counting successes/failures. A large audience means a long
  loop in a process that can spin down or restart mid-send, with no resume,
  and it can run into provider rate limits. Announcement mail is also
  bulk-like mail; it currently has no `List-Unsubscribe` header or opt-out
  handling, which mailbox providers increasingly expect for bulk senders.

Recommended next steps, in order, when email volume or importance grows:

1. An outbox table (recipient, template, payload, status, attempts) written
   in the same operation as the triggering action, drained by a worker with
   exponential-backoff retry and an idempotency key per message, so restarts
   and provider blips stop losing mail. On Render free this needs care:
   the worker only runs while the service is awake.
2. Resend webhooks for bounce/complaint events, recorded against users so
   dead addresses stop being mailed.
3. DMARC report monitoring and the `p=none` → `quarantine` → `reject`
   progression above.
4. Batch/rate-limit-aware announcement sending with unsubscribe handling,
   kept separate from transactional mail (ideally a separate subdomain).
5. Alerting on `[email] CONFIG ERROR` at boot and on repeated send failures,
   so a broken key or unverified domain is noticed before students report it.

## Test mode

- With `NODE_ENV=test`, sends never leave the process: they are logged as
  suppressed and return a placeholder id. Tests can capture payloads with
  `setEmailDeliveryForTests({ sent: [] })` from `email.service.js`.
- Never put a real `RESEND_API_KEY` in `.env.test` or CI. The suppression is
  a safety net, not a licence to configure real credentials in tests.
- In development with no provider configured, the message text (including
  reset links) is logged as `[DEV PREVIEW]` so flows can be tested locally.
  That preview never happens in production.

## Checklist for Daniel

Code is done; these steps need account/DNS access and cannot be done from
the repo:

- [ ] Decide the sending domain: root `testflow.com.ng` (keeps
      `hello@testflow.com.ng`) or a subdomain such as `mail.testflow.com.ng`
      (then `EMAIL_FROM` must use an address on that subdomain).
- [ ] In Resend: add that domain, copy the exact DKIM/SPF records from its
      Records tab into DNS for `testflow.com.ng` (placeholders in the table
      above; the DKIM `p=` value comes only from the dashboard), wait for
      the domain to show verified.
- [ ] Add or update the single `_dmarc` TXT record, starting at `p=none`
      with a `rua` mailbox that is actually read.
- [ ] Create a Resend API key; set `RESEND_API_KEY`, `EMAIL_FROM`,
      `CLIENT_URL` (and `NODE_ENV=production`) in Render environment
      variables; leave all `SMTP_*` unset there; redeploy.
- [ ] Check boot logs for `[email] CONFIG ERROR`, then
      `GET /api/admin/email/status` and `POST /api/admin/email/test` as
      super admin; confirm arrival plus `spf=pass`, `dkim=pass`,
      `dmarc=pass` in the headers, and the send in Resend logs.
- [ ] Send one real password reset to a test account and click the link.
- [ ] Later, once DMARC reports are clean: move DMARC to `p=quarantine`,
      then `p=reject`.
