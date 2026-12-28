import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeProperties, buildEvent, CLIENT_EVENTS } from '../src/services/productAnalytics.service.js';
import { fingerprintFor } from '../src/services/errorTracking.service.js';
import { extractProviderFeeKobo } from '../src/utils/paystackFee.js';
import { clampPageLimit, clampLimit, escapeRegex, csvRow } from '../src/utils/pagination.js';
import { AuditLog } from '../src/models/AuditLog.js';

describe('product analytics sanitization', () => {
  it('drops PII keys, nested values and oversized strings', () => {
    const out = sanitizeProperties({
      planKey: 'plus',
      email: 'a@b.c',
      fullName: 'X',
      nested: { a: 1 },
      count: 3,
      flag: true,
      long: 'x'.repeat(500),
    });
    assert.equal(out.planKey, 'plus');
    assert.equal(out.email, undefined);
    assert.equal(out.fullName, undefined);
    assert.equal(out.nested, undefined);
    assert.equal(out.count, 3);
    assert.equal(out.long.length, 120);
  });

  it('builds actor keys and strips query strings from paths', () => {
    const guest = buildEvent({ name: 'page_view', anonymousId: 'anon_1', path: '/library?token=secret' });
    assert.equal(guest.actorKey, 'a:anon_1');
    assert.equal(guest.path, '/library');
    assert.equal(buildEvent({ name: 'page_view' }), null);
    assert.ok(CLIENT_EVENTS.includes('page_view'));
  });
});

describe('error fingerprint', () => {
  it('is stable and separates routes', () => {
    const a = fingerprintFor({ source: 'server', name: 'Error', message: 'boom', route: '/api/x' });
    const b = fingerprintFor({ source: 'server', name: 'Error', message: 'boom', route: '/api/x' });
    const c = fingerprintFor({ source: 'server', name: 'Error', message: 'boom', route: '/api/y' });
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

describe('paystack fee extraction', () => {
  it('reads fees from normalized, raw and webhook shapes', () => {
    assert.equal(extractProviderFeeKobo({ providerFeeKobo: 1500 }), 1500);
    assert.equal(extractProviderFeeKobo({ fees: 750 }), 750);
    assert.equal(extractProviderFeeKobo({ raw: { fees: 200 } }), 200);
    assert.equal(extractProviderFeeKobo({ data: { fees: 0 } }), 0);
    assert.equal(extractProviderFeeKobo({}), null);
    assert.equal(extractProviderFeeKobo({ fees: -5 }), null);
    assert.equal(extractProviderFeeKobo(null), null);
  });
});

describe('pagination and csv guards', () => {
  it('clamps page and limit', () => {
    assert.deepEqual(clampPageLimit({ page: '-3', limit: '100000' }), { page: 1, limit: 100, skip: 0 });
    assert.deepEqual(clampPageLimit({ page: '2', limit: '10' }), { page: 2, limit: 10, skip: 10 });
    assert.equal(clampLimit('abc'), 20);
    assert.equal(clampLimit('-1'), 1);
  });

  it('escapes regex and neutralizes csv formulas', () => {
    assert.equal(escapeRegex('a.*b'), 'a\\.\\*b');
    assert.equal(csvRow(['=SUM(A1)', 'a,b', 'say "hi"']), `'=SUM(A1),"a,b","say ""hi"""`);
  });
});

describe('audit log enum completeness', () => {
  it('covers every action and targetType used in src', () => {
    const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const actions = new Set();
    const targets = new Set();
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) {
          const text = fs.readFileSync(full, 'utf8');
          for (const m of text.matchAll(/action:\s*'([A-Z][A-Z_]+)'/g)) actions.add(m[1]);
          for (const m of text.matchAll(/targetType:\s*'([A-Za-z]+)'/g)) targets.add(m[1]);
        }
      }
    };
    walk(srcDir);
    const actionEnum = AuditLog.schema.path('action').enumValues;
    const targetEnum = AuditLog.schema.path('targetType').enumValues;
    for (const action of actions) assert.ok(actionEnum.includes(action), `missing audit action ${action}`);
    for (const target of targets) assert.ok(targetEnum.includes(target), `missing audit targetType ${target}`);
  });
});
