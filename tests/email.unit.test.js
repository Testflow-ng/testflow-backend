import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { parseEmailFrom, assessEmailConfig } = await import('../src/config/emailConfig.js');
const emailService = await import('../src/services/email.service.js');
const emailAdmin = await import('../src/controllers/emailAdmin.controller.js');

describe('parseEmailFrom', () => {
  it('parses display name and bare address forms', () => {
    assert.deepEqual(parseEmailFrom('Testflow <hello@testflow.com.ng>'), {
      displayName: 'Testflow',
      address: 'hello@testflow.com.ng',
      domain: 'testflow.com.ng',
    });
    assert.deepEqual(parseEmailFrom(' "Lagos Academy" <Mail@Mail.Testflow.com.ng> '), {
      displayName: 'Lagos Academy',
      address: 'mail@mail.testflow.com.ng',
      domain: 'mail.testflow.com.ng',
    });
    assert.equal(parseEmailFrom('hello@testflow.com.ng').domain, 'testflow.com.ng');
  });

  it('rejects malformed and header-injecting values', () => {
    for (const bad of ['', 'not-an-email', 'Name <a@b>', 'Name <a@b.c', '<a@b.c> extra', 'a@b.c\r\nBcc: x@y.z', null, undefined, 42]) {
      assert.equal(parseEmailFrom(bad), null, String(bad));
    }
  });
});

describe('assessEmailConfig', () => {
  it('accepts a production Resend setup', () => {
    const status = assessEmailConfig({
      NODE_ENV: 'production',
      RESEND_API_KEY: 're_test_placeholder',
      EMAIL_FROM: 'Testflow <hello@testflow.com.ng>',
      CLIENT_URL: 'https://www.testflow.com.ng',
    });
    assert.equal(status.provider, 'resend');
    assert.equal(status.configured, true);
    assert.deepEqual(status.errors, []);
    assert.deepEqual(status.warnings, []);
    assert.ok(!JSON.stringify(status).includes('re_test_placeholder'), 'never leaks the key');
  });

  it('errors in production when no provider is configured, warns in development', () => {
    const prod = assessEmailConfig({ NODE_ENV: 'production', CLIENT_URL: 'https://www.testflow.com.ng' });
    assert.equal(prod.provider, 'none');
    assert.equal(prod.configured, false);
    assert.match(prod.errors.join(' '), /No email provider/);

    const dev = assessEmailConfig({ NODE_ENV: 'development' });
    assert.deepEqual(dev.errors, []);
    assert.match(dev.warnings.join(' '), /No email provider/);
  });

  it('warns that SMTP-only production mail breaks on Render free', () => {
    const status = assessEmailConfig({
      NODE_ENV: 'production',
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: 587,
      SMTP_USER: 'u',
      SMTP_PASS: 'p',
      EMAIL_FROM: 'Testflow <hello@testflow.com.ng>',
      CLIENT_URL: 'https://www.testflow.com.ng',
    });
    assert.equal(status.provider, 'smtp');
    assert.match(status.warnings.join(' '), /Render free/);
  });

  it('flags half-configured SMTP, a foreign from-domain and a bad key shape', () => {
    const status = assessEmailConfig({
      NODE_ENV: 'production',
      RESEND_API_KEY: 'not-a-resend-key',
      EMAIL_FROM: 'Testflow <hello@example.com>',
      SMTP_HOST: 'smtp.example.com',
      CLIENT_URL: 'https://www.testflow.com.ng',
    });
    const warnings = status.warnings.join(' ');
    assert.match(warnings, /half-configured/);
    assert.match(warnings, /not testflow\.com\.ng/);
    assert.match(warnings, /does not start with "re_"/);
  });

  it('errors when production email links would point at localhost', () => {
    const status = assessEmailConfig({
      NODE_ENV: 'production',
      RESEND_API_KEY: 're_test_placeholder',
      EMAIL_FROM: 'Testflow <hello@testflow.com.ng>',
      CLIENT_URL: 'http://localhost:5173',
    });
    assert.equal(status.configured, false);
    assert.match(status.errors.join(' '), /CLIENT_URL/);
  });

  it('warns when EMAIL_FROM falls back to the default in production', () => {
    const status = assessEmailConfig({
      NODE_ENV: 'production',
      RESEND_API_KEY: 're_test_placeholder',
      CLIENT_URL: 'https://www.testflow.com.ng',
    });
    assert.equal(status.from, 'Testflow <hello@testflow.com.ng>');
    assert.equal(status.fromIsDefault, true);
    assert.match(status.warnings.join(' '), /EMAIL_FROM is not set/);
  });
});

describe('email status and admin test endpoint', () => {
  const invoke = async (handler, req) => {
    const outcome = { body: null, error: null };
    const res = { json: (body) => { outcome.body = body; } };
    await handler(req, res, (err) => { outcome.error = err; });
    return outcome;
  };

  it('status is a dry run with no secrets', async () => {
    const { body, error } = await invoke(emailAdmin.getEmailStatus, {});
    assert.equal(error, null);
    assert.equal(body.email.environment, 'test');
    assert.equal(body.email.deliverySuppressed, true);
    assert.ok(!JSON.stringify(body).includes('RESEND_API_KEY='));
  });

  it('test mail goes only to the requesting admin, whatever the body says, with a cooldown', async () => {
    emailAdmin.resetEmailTestCooldownForTests();
    const sent = [];
    emailService.setEmailDeliveryForTests({ sent });
    try {
      const req = {
        user: { _id: 'admin-1', email: 'admin@testflow.com.ng' },
        body: { to: 'someone-else@example.com' },
      };
      const first = await invoke(emailAdmin.sendEmailTest, req);
      assert.equal(first.error, null);
      assert.equal(first.body.to, 'admin@testflow.com.ng');
      assert.equal(first.body.suppressed, true, 'test mode never delivers externally');
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].to, ['admin@testflow.com.ng']);

      const second = await invoke(emailAdmin.sendEmailTest, req);
      assert.equal(second.body, null);
      assert.equal(second.error.statusCode, 429);
      assert.equal(second.error.code, 'EMAIL_TEST_COOLDOWN');
      assert.equal(sent.length, 1, 'cooldown blocks a second send');
    } finally {
      emailService.setEmailDeliveryForTests(null);
      emailAdmin.resetEmailTestCooldownForTests();
    }
  });
});
