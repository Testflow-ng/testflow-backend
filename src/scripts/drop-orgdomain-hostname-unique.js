/**
 * Drop the legacy plain unique index on orgdomains.hostname.
 *   node src/scripts/drop-orgdomain-hostname-unique.js --dry-run   # report only, drops nothing
 *   node src/scripts/drop-orgdomain-hostname-unique.js             # drop it
 *
 * The model now ships a partial unique index (live statuses only) so a removed domain can be
 * re-claimed. Mongoose autoIndex never drops the old plain `hostname_1` unique index, which
 * would keep bouncing re-claims with E11000. Runs once per environment; idempotent.
 */
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../config/db.js';
import { logger } from '../utils/logger.js';

export const runMigration = async ({ dryRun = false } = {}) => {
  await connectDB();
  try {
    const coll = mongoose.connection.collection('orgdomains');
    const indexes = await coll.indexes();
    const stale = indexes.find(
      (i) => i?.unique && i?.key?.hostname === 1 && Object.keys(i.key).length === 1 && !i.partialFilterExpression,
    );
    if (!stale) {
      logger.info('orgdomains.hostname plain unique index not found; nothing to drop.');
      return { dropped: false, dryRun };
    }
    if (dryRun) {
      logger.info(`would drop unique index "${stale.name}" on orgdomains.hostname`);
      return { dropped: false, dryRun: true, index: stale.name };
    }
    await coll.dropIndex(stale.name);
    logger.info(`dropped unique index "${stale.name}" on orgdomains.hostname`);
    return { dropped: true, index: stale.name };
  } finally {
    await disconnectDB();
  }
};

if (process.argv[1]?.endsWith('drop-orgdomain-hostname-unique.js')) {
  const dryRun = process.argv.includes('--dry-run');
  runMigration({ dryRun }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
