import './_env.test.js';
process.env.CSRF_TOKEN_MODE = 'enforce';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
const { csrfProtect } = await import('../src/middleware/csrf.js');

const run = ({ method = 'POST', url, cookies = {}, headers = {} }) => {
  let error = null;
  const req = {
    method,
    originalUrl: url,
    cookies,
    get: (name) => headers[name.toLowerCase()],
  };
  csrfProtect(req, {}, (err) => { error = err ?? null; });
  return error;
};

const session = { tf_access: 'access', tf_csrf: 'secret-token' };

describe('csrfProtect (unit)', () => {
  it('rejects an unsafe cookie request with no token header', () => {
    const err = run({ url: '/api/admin/questions/bulk-publish', cookies: session });
    assert.equal(err?.code, 'CSRF_TOKEN');
  });

  it('accepts the matching double-submit token', () => {
    const err = run({
      url: '/api/admin/questions/bulk-publish',
      cookies: session,
      headers: { 'x-csrf-token': 'secret-token' },
    });
    assert.equal(err, null);
  });

  it('exempts refresh from the token check so an expired access cookie can renew', () => {
    // The refresh cookie is path-scoped to this route and the CSRF cookie may
    // be unreadable on the page host; the origin check still applies.
    assert.equal(run({ url: '/api/auth/refresh', cookies: { tf_refresh: 'r', tf_csrf: 'secret-token' } }), null);
    assert.equal(run({ url: '/api/v1/public/auth/refresh', cookies: { tfo_refresh: 'r', tfo_csrf: 'secret-token' } }), null);
  });

  it('exempts tenant pre-session endpoints from the token check', () => {
    for (const url of [
      '/api/v1/public/auth/login',
      '/api/v1/public/auth/register',
      '/api/v1/public/auth/google/complete',
      '/api/v1/public/auth/testflow/complete',
    ]) {
      assert.equal(run({ url, cookies: session }), null, url);
    }
  });

  it('still rejects a disallowed origin on exempt routes', () => {
    const err = run({
      url: '/api/auth/refresh',
      cookies: { tf_refresh: 'r' },
      headers: { origin: 'https://evil.example.com' },
    });
    assert.equal(err?.code, 'CSRF_ORIGIN');
  });
});
