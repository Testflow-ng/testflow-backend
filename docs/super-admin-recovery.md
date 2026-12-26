# Super-admin recovery runbook

How to regain `super_admin` when the super-admin login is forgotten but a
normal `admin` account still exists (or its email is known). There is **no
backdoor endpoint** and none should ever be added: recovery requires shell
access to the host or the production `MONGODB_URI`, and that access is the
proof of operator control.

## First try: password reset (no shell needed)

A forgot-password flow already exists:

- `POST /api/auth/forgot-password` with `{ "email": "<account email>" }`
  (also reachable from the web app's forgot-password page).
- If the account exists, a single-use reset link is emailed:
  `<CLIENT_URL>/reset-password?token=...`, valid **30 minutes**.
- Completing the reset sets a new password and bumps `tokenVersion`, which
  signs out every existing session.
- The response never reveals whether the account exists, and requests are
  rate-limited (6/hour per IP + email), so do not spam it.

This is **email-dependent**. It only works if transactional email is
actually configured and delivering (Resend on Render; SMTP ports are
blocked on Render free services) — see [email-setup.md](email-setup.md).
Check spam/promotions too. If the super-admin account's inbox is reachable
and mail works, reset that password and you are done. If mail is broken or
the inbox is lost, use the promotion script below on an existing `admin`
account whose password you do know.

## The promotion script and its guards

`src/scripts/promote-super-admin.js` promotes an **existing** `admin` (or
`super_admin`) account. It refuses to run unless **all** of these hold:

1. `PROMOTE_SUPER_ADMIN_EMAIL` is set and exactly matches the email passed
   on the command line (you must name the target twice).
2. `CONFIRM_PROMOTE_SUPER_ADMIN=yes` is set (required even for a dry run,
   so the dry run proves the exact apply command).
3. The account exists. The script never creates accounts.
4. The account's current role is `admin` or `super_admin`. A `student`
   (or legacy `advertiser`) account is refused outright.

It is a **dry run by default** (prints current role and the planned change,
writes nothing). `--apply` performs the write: role becomes `super_admin`,
`tokenVersion` is incremented (every existing session for that account is
signed out; log in again afterwards), and an `AdminAction` audit record
(tool `promote-super-admin`, action `promote_super_admin`, with before/after
role and tokenVersion) is written. The audit `actor` is the target account
itself, with a note explaining shell recovery, because there is no logged-in
operator to attribute it to.

Prerequisite: this code must be deployed (merged and live on Render) for the
Render-shell path, or present in your local checkout for the local path.
Know the exact email of the existing admin account before starting.

## Path A: Render shell (paid instance types only)

Render **free web services have no shell access and no one-off jobs**
(<https://render.com/docs/free>). If the backend is on a free instance, use
Path B instead (or temporarily upgrade the instance type, run this, then
downgrade). On a paid instance:

1. Render Dashboard → the backend web service → **Shell** tab.
2. Dry run first (replace the placeholder email in **both** places):

   ```bash
   PROMOTE_SUPER_ADMIN_EMAIL=you@example.com CONFIRM_PROMOTE_SUPER_ADMIN=yes \
     node src/scripts/promote-super-admin.js you@example.com
   ```

   Expect output showing the account, `Current role: admin`,
   `New role: super_admin`, the tokenVersion bump, and
   `DRY RUN: nothing was written.`
3. If (and only if) the dry run names the right account and role, apply:

   ```bash
   PROMOTE_SUPER_ADMIN_EMAIL=you@example.com CONFIRM_PROMOTE_SUPER_ADMIN=yes \
     node src/scripts/promote-super-admin.js you@example.com --apply
   ```

   Expect `Promoted ... to super_admin. Audit record: <id>`.
4. Do **not** save `PROMOTE_SUPER_ADMIN_EMAIL` or
   `CONFIRM_PROMOTE_SUPER_ADMIN` in Render's Environment tab. Inline
   variables in the shell command exist only for that command; saved ones
   would leave the gate permanently half-open. If you did save them, delete
   them now.

The shell already has the production `MONGODB_URI` and other env vars, so
nothing else needs configuring.

## Path B: local machine against MongoDB Atlas (works on Render free)

This runs the same script from your computer against the production
database. Treat the connection string like a root password: never commit
it, never paste it into chat/tickets, and remove your IP from Atlas when
done.

1. Get the production URI: Render Dashboard → backend service →
   **Environment** → reveal `MONGODB_URI` and copy it.
2. Allow your current IP in Atlas: MongoDB Atlas → your project →
   **Network Access** → **Add IP Address** → **Add Current IP Address**
   (a single `/32` entry; do not use `0.0.0.0/0`). Wait until the entry
   shows **Active**.
3. In a local checkout of this repo at the deployed commit, with
   dependencies installed (`npm ci`), dry run (bash/zsh):

   ```bash
   MONGODB_URI='<paste production URI>' \
   PROMOTE_SUPER_ADMIN_EMAIL=you@example.com CONFIRM_PROMOTE_SUPER_ADMIN=yes \
     node src/scripts/promote-super-admin.js you@example.com
   ```

   PowerShell equivalent:

   ```powershell
   $env:MONGODB_URI = '<paste production URI>'
   $env:PROMOTE_SUPER_ADMIN_EMAIL = 'you@example.com'
   $env:CONFIRM_PROMOTE_SUPER_ADMIN = 'yes'
   node src/scripts/promote-super-admin.js you@example.com
   ```

   Note: the script also loads the app env config; if your local `.env`
   sets a different `MONGODB_URI`, the inline variable above wins for that
   command, but double-check the dry-run output names the expected account
   before applying. In production mode (`NODE_ENV=production`) the JWT
   secrets must also be present or the process refuses to boot; leaving
   `NODE_ENV` unset locally avoids that.
4. Apply by adding `--apply` to the same command.
5. Clean up immediately:
   - Atlas → **Network Access** → delete the IP entry you added.
   - Close the terminal (or `unset MONGODB_URI PROMOTE_SUPER_ADMIN_EMAIL
     CONFIRM_PROMOTE_SUPER_ADMIN`; PowerShell:
     `Remove-Item Env:MONGODB_URI, Env:PROMOTE_SUPER_ADMIN_EMAIL, Env:CONFIRM_PROMOTE_SUPER_ADMIN`).
   - Make sure the URI was not saved into any file (`.env`, notes, shell
     history files you share). If it leaked anywhere, rotate the Atlas
     database user's password and update `MONGODB_URI` on Render.

## Verify in MongoDB Atlas

1. Atlas → **Database** → your cluster → **Browse Collections**.
2. Open the application database (the name in the `MONGODB_URI` path) →
   `users` collection → filter `{ email: "you@example.com" }`.
   Confirm `role: "super_admin"` and that `tokenVersion` increased by 1
   from the dry-run output.
3. Open the `adminactions` collection → filter
   `{ tool: "promote-super-admin" }`, sorted by `createdAt` descending.
   The newest record should show your email in `before`/`after`, the role
   change, and the tokenVersion bump.
4. Log in to the web app with that account (old sessions were signed out
   by the tokenVersion bump) and open a super-admin-only surface, e.g.
   the admin roster (`GET /api/admin/roster` requires `super_admin`).

## Last resort: manual Atlas edit (avoid if the script can run)

Only if Node cannot run anywhere with database access. In Atlas
**Browse Collections** → `users`, find the document by email, confirm its
`role` is `admin` or `super_admin` (stop if it is `student`), then edit
exactly two fields: set `role` to `super_admin` and increment
`tokenVersion` by 1. Then insert an audit document into `adminactions`
with `actor` and `targetId` set to that user's `_id`, `tool:
"promote-super-admin"`, `action: "promote_super_admin"`, a unique
`idempotencyKey` (e.g. `promote-super-admin:manual-<date>`), and
`before`/`after` objects recording the old/new role and tokenVersion.
The script does all of this atomically enough and with guards; a manual
edit has none, which is why it is the last resort. The same manual audit
insert is the fix if the script ever reports
`PROMOTION APPLIED BUT AUDIT WRITE FAILED`.

## seed-founder.js (creating a founder account from scratch)

`src/scripts/seed-founder.js` no longer contains any credential. It reads
everything from the environment and refuses to run if anything is missing:

```bash
FOUNDER_EMAIL=you@example.com FOUNDER_PASSWORD='<new strong password>' \
  node src/scripts/seed-founder.js
# optional: FOUNDER_FULL_NAME='Your Name'
```

The password must satisfy the app policy (8-72 characters, a letter and a
number) and is hashed by the model before storage. If the account already
exists, its password is **not** changed; it is promoted to `super_admin`,
its `tokenVersion` is bumped, and an audit record is written. For recovery
of a known admin account, prefer `promote-super-admin.js` — it has the
stronger guards (double-named target, explicit confirmation, dry run).

## Security follow-up: rotate the previously hardcoded password

Earlier versions of `seed-founder.js` (and the old
`promote-super-admin.js` email) hardcoded real values in git. Removing them
from the current code does **not** remove them from git history, forks, or
anyone's clone. Treat that password as compromised:

1. Change the password on that account now (forgot-password flow, or
   change-password while logged in), even if you believe the account is
   unused.
2. If that password was reused anywhere else (email, hosting, Atlas,
   GitHub), rotate it there too and stop reusing it.
3. Check the account's recent activity / audit records for logins or
   actions you do not recognise.
4. Rewriting git history does not undo exposure and breaks every clone;
   only do it as a coordinated decision, and still rotate first.

## Troubleshooting

| Symptom | Meaning / fix |
| --- | --- |
| `PROMOTE_SUPER_ADMIN_EMAIL is not set` | Set it inline as shown; it must match the CLI email. |
| `does not match the email argument` | Typo between the two namings. Fix and re-run the dry run. |
| `CONFIRM_PROMOTE_SUPER_ADMIN must be set to exactly "yes"` | Set it to lowercase `yes`, no quotes needed in bash. |
| `no account exists for ...` | Wrong email, or the admin account was never created. The script will not create it. |
| `has role "student"` | Refused by design. Promote a real admin account instead; making a student super_admin requires a deliberate decision outside recovery. |
| Connection timeout / `MongooseServerSelectionError` (Path B) | Your IP is not (yet) in Atlas Network Access, or the URI is wrong. Check both; wait for the allowlist entry to become Active. |
| `the account changed while this script was running` | Concurrent change detected; re-run the dry run and inspect before applying. |
| `PROMOTION APPLIED BUT AUDIT WRITE FAILED` | Promotion is live; insert the audit record manually (see last-resort section) before anything else. |
| Still seeing normal-admin UI after promotion | Old session: log out and back in. The tokenVersion bump should already have forced this. |
