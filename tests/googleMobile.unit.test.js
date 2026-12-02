import './_env.test.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const AUDIENCE = 'web-client.apps.googleusercontent.com';
const KID = 'test-key';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;

const sign = (claims = {}, { key = privateKey, kid = KID, expiresIn = '5m' } = {}) =>
  jwt.sign(
    { email: 'Ada@Example.com', email_verified: true, name: 'Ada Lovelace', picture: 'https://p/ada.png', ...claims },
    key,
    { algorithm: 'RS256', keyid: kid, audience: AUDIENCE, issuer: 'https://accounts.google.com', expiresIn },
  );

describe('Google mobile ID token check', () => {
  let realFetch;
  let google;

  beforeEach(async () => {
    google = await import('../src/services/googleAuth.service.js');
    google.resetGoogleCertCache();
    realFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ [KID]: publicPem }), { headers: { 'cache-control': 'max-age=3600' } });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('accepts a valid token and returns the profile', async () => {
    const profile = await google.profileFromIdToken(sign(), AUDIENCE);
    assert.deepEqual(profile, { email: 'ada@example.com', fullName: 'Ada Lovelace', avatarUrl: 'https://p/ada.png' });
  });

  it('refuses a token signed by someone else', async () => {
    await assert.rejects(google.profileFromIdToken(sign({}, { key: stranger }), AUDIENCE), { code: 'GOOGLE_TOKEN_INVALID' });
  });

  it('refuses a token meant for another app', async () => {
    await assert.rejects(google.profileFromIdToken(sign(), 'other.apps.googleusercontent.com'), { code: 'GOOGLE_TOKEN_INVALID' });
  });

  it('refuses an expired token', async () => {
    await assert.rejects(google.profileFromIdToken(sign({}, { expiresIn: -10 }), AUDIENCE), { code: 'GOOGLE_TOKEN_INVALID' });
  });

  it('refuses a token from an unknown key', async () => {
    await assert.rejects(google.profileFromIdToken(sign({}, { kid: 'nope' }), AUDIENCE), { code: 'GOOGLE_TOKEN_INVALID' });
  });

  it('refuses an email Google has not verified', async () => {
    await assert.rejects(google.profileFromIdToken(sign({ email_verified: false }), AUDIENCE), { code: 'GOOGLE_UNVERIFIED' });
  });

  it('refuses a token from the wrong issuer', async () => {
    const forged = jwt.sign({ email: 'a@b.c', email_verified: true }, privateKey, {
      algorithm: 'RS256', keyid: KID, audience: AUDIENCE, issuer: 'https://evil.example', expiresIn: '5m',
    });
    await assert.rejects(google.profileFromIdToken(forged, AUDIENCE), { code: 'GOOGLE_TOKEN_INVALID' });
  });

  it('fetches Google keys once and reuses them', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ [KID]: publicPem }), { headers: { 'cache-control': 'max-age=3600' } });
    };
    await google.profileFromIdToken(sign(), AUDIENCE);
    await google.profileFromIdToken(sign(), AUDIENCE);
    assert.equal(calls, 1);
  });
});
