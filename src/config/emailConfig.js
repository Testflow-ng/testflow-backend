/**
 * Email configuration assessment. Pure (no env, no I/O) so it can be unit
 * tested and reused by boot logging and the super-admin status endpoint.
 * See docs/email-setup.md for the operational setup this checks for.
 */

export const DEFAULT_EMAIL_FROM = 'Testflow <hello@testflow.com.ng>';
export const EXPECTED_FROM_DOMAIN = 'testflow.com.ng';

const ADDRESS_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/**
 * Parse an EMAIL_FROM value: either `Display Name <user@domain>` or a bare
 * `user@domain`. Returns { displayName, address, domain } or null.
 */
export const parseEmailFrom = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;

  const bracketed = /^(.*?)<([^<>]+)>$/.exec(trimmed);
  const address = (bracketed ? bracketed[2] : trimmed).trim().toLowerCase();
  if (!ADDRESS_RE.test(address)) return null;

  const displayName = bracketed
    ? bracketed[1].trim().replace(/^"(.*)"$/, '$1').trim()
    : '';
  return { displayName, address, domain: address.split('@')[1] };
};

const isLocalUrl = (value) => {
  try {
    const { hostname } = new URL(value);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  } catch {
    return false;
  }
};

/**
 * Assess email-related env values. Never includes secret values in the
 * result, only whether they are present.
 *
 * Returns { provider, configured, from, fromDomain, fromIsDefault,
 *           resendConfigured, smtpConfigured, errors, warnings }
 * `errors` are problems that mean production mail will not be delivered;
 * `warnings` are problems that degrade deliverability or surprise later.
 */
export const assessEmailConfig = (env = {}) => {
  const errors = [];
  const warnings = [];
  const isProduction = env.NODE_ENV === 'production';

  const fromIsDefault = !env.EMAIL_FROM;
  const from = env.EMAIL_FROM || DEFAULT_EMAIL_FROM;
  const parsedFrom = parseEmailFrom(from);
  if (!parsedFrom) {
    errors.push(
      `EMAIL_FROM is not a valid sender (expected "Name <user@domain>" or "user@domain"): ${JSON.stringify(env.EMAIL_FROM)}`,
    );
  } else if (fromIsDefault && isProduction) {
    warnings.push(
      `EMAIL_FROM is not set; defaulting to ${DEFAULT_EMAIL_FROM}. Set it explicitly on the host so the sender is intentional.`,
    );
  }

  if (
    parsedFrom &&
    parsedFrom.domain !== EXPECTED_FROM_DOMAIN &&
    !parsedFrom.domain.endsWith(`.${EXPECTED_FROM_DOMAIN}`)
  ) {
    warnings.push(
      `EMAIL_FROM domain "${parsedFrom.domain}" is not ${EXPECTED_FROM_DOMAIN} (or a subdomain). ` +
        'Resend will reject mail unless that exact domain is verified in Resend.',
    );
  }

  const resendConfigured = Boolean(env.RESEND_API_KEY);
  if (resendConfigured && !String(env.RESEND_API_KEY).startsWith('re_')) {
    warnings.push('RESEND_API_KEY does not start with "re_"; check it was copied correctly.');
  }

  const smtpConfigured = Boolean(env.SMTP_HOST && env.SMTP_PORT);
  if (Boolean(env.SMTP_HOST) !== Boolean(env.SMTP_PORT)) {
    warnings.push(
      'SMTP is half-configured (SMTP_HOST and SMTP_PORT must both be set); the SMTP fallback is disabled.',
    );
  }
  if (Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASS)) {
    warnings.push('SMTP_USER and SMTP_PASS should be set together; one of them is missing.');
  }

  const provider = resendConfigured ? 'resend' : smtpConfigured ? 'smtp' : 'none';

  if (provider === 'none') {
    const message =
      'No email provider is configured (set RESEND_API_KEY, preferred, or SMTP_HOST/SMTP_PORT). ' +
      'Password-reset, receipt, invitation and announcement emails will not be delivered.';
    if (isProduction) errors.push(message);
    else warnings.push(`${message} In development the message text is logged instead.`);
  }

  if (provider === 'smtp' && isProduction) {
    warnings.push(
      'Email is configured over SMTP only. Render free web services block outbound SMTP ports ' +
        '25/465/587, so this will time out there; use Resend (HTTPS API) instead. See docs/email-setup.md.',
    );
  }

  if (isProduction && env.CLIENT_URL && isLocalUrl(env.CLIENT_URL)) {
    errors.push(
      `CLIENT_URL is ${env.CLIENT_URL} in production; links inside emails (password reset, receipts) will point at localhost.`,
    );
  }
  if (isProduction && env.EMAIL_ASSET_URL && isLocalUrl(env.EMAIL_ASSET_URL)) {
    warnings.push('EMAIL_ASSET_URL points at localhost in production; the email logo will not load.');
  }

  return {
    provider,
    configured: provider !== 'none' && errors.length === 0,
    from,
    fromDomain: parsedFrom?.domain ?? null,
    fromIsDefault,
    resendConfigured,
    smtpConfigured,
    errors,
    warnings,
  };
};
