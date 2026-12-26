# PolinRider checklist

The PolinRider payload was injected into this repo (and the frontend) more
than once, including after an earlier cleanup. Reinfection after cleanup
points at an infected developer machine or editor extension, not at the
repo. Cleaning the repo without cleaning the machine just schedules the
next injection.

Base clean commit: `52fd2c9 security: remove injected PolinRider payloads`.
Never run, deploy or check out code from before that commit without reading
the diff first. The archived `DANGER` repos must never be used.

## If you suspect a new injection

1. Stop. Do not run the code, do not `npm install` (lifecycle scripts), do
   not deploy.
2. Run `bash scripts/check-polinrider.sh` and
   `bash scripts/check-secrets.sh`. CI runs both on every push/PR.
3. Look at the diff: the payload is appended to the end of an existing file
   as one enormous obfuscated line, often with an unused `createRequire`
   shim added at the top. Entry points and scripts were the targets
   (`src/server.js`, seed/admin scripts, config files).
4. Remove the payload and the shim, then grep the whole tree again. Check
   the frontend repo too; both were hit.
5. Assume any secret that infected code could have read is compromised and
   rotate it (next section). "It probably did not run" is not evidence.

## Machine cleanup (every machine that touches these repos)

- [ ] Audit VS Code / editor extensions: remove anything you cannot name
      the publisher of, especially recently installed or auto-updated ones.
- [ ] Check for unexpected changes in other repos on the same machine.
- [ ] Reinstall dependencies from the lockfile with scripts disabled first:
      `npm ci --ignore-scripts`, review, then only enable scripts if a
      package genuinely needs them.
- [ ] Keep the editor and extensions updated; turn off extension
      auto-install from workspace recommendations you did not write.

## Secret rotation

Rotate, in the host secret store and provider dashboards, anything infected
code ever ran alongside: JWT access/refresh secrets, MongoDB credentials,
Paystack secret key, R2 access keys, Resend/SMTP keys, Google OAuth secret,
Firebase service account. Rotating JWT secrets signs everyone out; that is
preferable to leaving forged sessions possible. Also revoke MCP API tokens
(`DELETE /api/admin/api-tokens/:id`) and issue fresh ones.

## Standing guards

- CI (`.github/workflows/ci.yml`): unit tests, lint, PolinRider grep,
  secret grep, integration tests with a MongoDB service. Installs use
  `npm ci --ignore-scripts`.
- `scripts/check-polinrider.sh`: payload signature plus suspiciously long
  source lines.
- `scripts/check-secrets.sh`: common credential shapes and tracked `.env`
  files. Grep-based on purpose: no new dependency, no action licence.
- Review lockfile diffs. A dependency change nobody can explain is a stop.
- Library/MCP writes are admin-only and audited; a Student Pass never
  publishes content.
