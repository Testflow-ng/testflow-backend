#!/usr/bin/env node
/**
 * Backup / restore drill without mongodump: export every collection to a
 * JSON archive (BSON types preserved via EJSON), restore it into a
 * disposable target database, and verify collection counts match.
 *
 * Safety: the restore target must be a local/disposable database whose name
 * contains "drill", "test" or "scratch", unless --allow-remote-target is
 * passed explicitly. Never point the target at production.
 *
 * Usage:
 *   node scripts/backup-restore-drill.mjs export --uri mongodb://127.0.0.1:27019/testflow_drill_src --out /tmp/backup.json
 *   node scripts/backup-restore-drill.mjs restore --uri mongodb://127.0.0.1:27019/testflow_drill_dst --in /tmp/backup.json
 *   node scripts/backup-restore-drill.mjs drill --source <uri> --target <uri> --out /tmp/backup.json
 */
import fs from 'node:fs';
import mongoose from 'mongoose';

const { EJSON } = mongoose.mongo.BSON;

const args = Object.fromEntries(
  process.argv.slice(3).reduce((pairs, arg, i, arr) => {
    if (arg.startsWith('--')) pairs.push([arg.slice(2), arr[i + 1]]);
    return pairs;
  }, []),
);
const command = process.argv[2];

const dbNameOf = (uri) => {
  try {
    return new URL(uri).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
};

const assertDisposableTarget = (uri) => {
  if (process.argv.includes('--allow-remote-target')) return;
  const url = new URL(uri);
  const local = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  const name = dbNameOf(uri);
  if (!local || !/(drill|test|scratch)/i.test(name)) {
    throw new Error(
      `Refusing restore target "${url.hostname}/${name}": target must be local with drill/test/scratch in the db name, or pass --allow-remote-target.`,
    );
  }
};

const connect = async (uri) => {
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 8000 }).asPromise();
  return conn;
};

const exportDb = async (uri, out) => {
  const conn = await connect(uri);
  try {
    const collections = await conn.db.listCollections().toArray();
    const archive = { exportedAt: new Date().toISOString(), sourceDb: dbNameOf(uri), collections: {} };
    for (const { name } of collections) {
      if (name.startsWith('system.')) continue;
      const docs = await conn.db.collection(name).find({}).toArray();
      archive.collections[name] = docs;
      console.log(`export ${name}: ${docs.length}`);
    }
    fs.writeFileSync(out, EJSON.stringify(archive));
    console.log(`wrote ${out}`);
    return archive;
  } finally {
    await conn.close();
  }
};

const restoreDb = async (uri, input) => {
  assertDisposableTarget(uri);
  const archive = EJSON.parse(fs.readFileSync(input, 'utf8'));
  const conn = await connect(uri);
  const started = Date.now();
  try {
    const report = {};
    for (const [name, docs] of Object.entries(archive.collections)) {
      await conn.db.collection(name).deleteMany({});
      if (docs.length) await conn.db.collection(name).insertMany(docs, { ordered: false });
      const count = await conn.db.collection(name).countDocuments({});
      report[name] = { expected: docs.length, restored: count, ok: count === docs.length };
      console.log(`restore ${name}: ${count}/${docs.length} ${report[name].ok ? 'ok' : 'MISMATCH'}`);
    }
    const ok = Object.values(report).every((row) => row.ok);
    console.log(JSON.stringify({ ok, restoreMs: Date.now() - started, collections: report }, null, 2));
    if (!ok) process.exitCode = 1;
    return report;
  } finally {
    await conn.close();
  }
};

if (command === 'export') await exportDb(args.uri, args.out);
else if (command === 'restore') await restoreDb(args.uri, args.in);
else if (command === 'drill') {
  const archive = await exportDb(args.source, args.out);
  console.log(`backup timestamp ${archive.exportedAt}`);
  await restoreDb(args.target, args.out);
} else {
  console.error('Usage: backup-restore-drill.mjs export|restore|drill (see file header)');
  process.exitCode = 2;
}
