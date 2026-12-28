# Backup and restore drill

Status: runbook. A backup that has never been restored is a hope, not a
backup. Run this drill at least quarterly and after any database/host change.
Record the date, operator, backup used and result at the bottom of this file
(or in the team log) every time.

## What must be recoverable

1. MongoDB: users, subjects, questions, library books/notes metadata,
   payments/entitlements, organisations, audit/admin actions, API tokens
   (hashes only).
2. Cloudflare R2 bucket: library PDFs, note images, org assets. The database
   only holds keys (`fileKey`, `images`), so a database restore without the
   bucket gives a shelf of dead links, and a bucket without the database
   gives orphaned files. Back up and restore them as a pair, as close in
   time as possible.
3. Configuration: env var names and where each secret lives (host secret
   store). Never back up secret values into git or a shared doc.

## Backup setup to verify

- [ ] MongoDB automated backups enabled on the host (Atlas/host snapshot or
      scheduled `mongodump`), retention at least 7 daily + 4 weekly.
- [ ] R2 bucket versioning or a scheduled copy to a second bucket/account.
      Check whether object deletes are recoverable and for how long.
- [ ] One backup copy outside the primary host/account, so losing the
      account does not lose the backups with it.
- [ ] Backup jobs alert on failure. A silently failing job is the usual way
      this goes wrong.

If any box is unchecked, that is the first fix. Do not run the drill against
production data to "test" it.

## Scripted drill (database only)

`npm run backup:drill -- --source <uri> --target <disposable-uri> --out /tmp/backup.json`
exports every collection to a JSON archive, restores it into the disposable
target and verifies counts. The target must be local with drill/test/scratch
in the database name unless `--allow-remote-target` is passed deliberately.
This proves the restore path; it does not prove production backups exist.
R2 objects still need the paired restore below.

## Drill (restore into a throwaway environment)

Prerequisites: a disposable MongoDB (local docker-compose test DB or a
scratch Atlas cluster) and a scratch R2 bucket or local object store. Never
point a drill at production `MONGODB_URI` or the production bucket.

1. Pick the most recent backup and note its timestamp.
2. Restore it into the scratch database:
   - Atlas/host snapshot: restore to a new cluster, or
   - `mongodump` archive: `mongorestore --uri "$SCRATCH_MONGODB_URI" --archive=<file> --gzip`
     (use `--nsFrom/--nsTo` if the database name must change).
3. Restore/copy the matching R2 objects into the scratch bucket.
4. Start the backend against the scratch database/bucket with test secrets:
   `MONGODB_URI=<scratch> npm start`, then check `GET /health`.
5. Verify, and write down the numbers:
   - [ ] Collection counts look sane: users, subjects, questions, books,
         notes, entitlements, organisations.
   - [ ] A known admin can sign in (or a fresh admin can be created).
   - [ ] A published book's download signs and the PDF opens (proves the
         database key and the restored object match).
   - [ ] A note's images load.
   - [ ] A public course page answers:
         `GET /api/public/library/courses/<known-slug>`.
   - [ ] Recent payment/entitlement rows exist up to the backup timestamp.
6. Measure: how old was the backup (data-loss window) and how long did the
   restore take (recovery time)? Those two numbers are the real RPO/RTO.
7. Destroy the scratch database/bucket and any downloaded archive. A drill
   copy of production data left lying around is a leak waiting to happen.

## If the drill fails

Treat it as an incident, not a chore: fix the backup job first, rerun the
drill, and only then trust the setup. Common causes: backups of the wrong
database, R2 objects not included, restore credentials missing, or the app
version needing a migration the backup predates.

## Drill log

| Date | Operator | Backup timestamp | Restore time | Result |
| --- | --- | --- | --- | --- |
| 2026-12-28 | Muse (local drill) | disposable local seed, not production | 49ms restore, counts verified 2/2, 1/1, 1/1 | Script proven locally; production backup still unverified, boxes above remain Daniel/host checks |
