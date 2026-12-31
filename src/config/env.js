import dotenv from 'dotenv';
import { z } from 'zod';
import { assessEmailConfig, parseEmailFrom } from './emailConfig.js';

dotenv.config();

const isProduction = process.env.NODE_ENV === 'production';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.preprocess((val) => (val === '' ? undefined : val), z.coerce.number().int().positive().default(5000)),
  CLIENT_URL: z.preprocess((val) => (typeof val === 'string' ? val.replace(/\/+$/, '') : val), z.string().url().default('http://localhost:5173')),
  MONGODB_URI: z.string().min(1).default('mongodb://127.0.0.1:27017/testflow'),

  JWT_ACCESS_SECRET: z.string().min(32).optional(),
  JWT_REFRESH_SECRET: z.string().min(32).optional(),
  JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),

  COOKIE_DOMAIN: z.string().optional(),

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.preprocess((val) => (val === '' ? undefined : val), z.coerce.number().int().positive().optional()),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  // Where the web app's /brand/ images are served for emails; falls back to CLIENT_URL.
  EMAIL_ASSET_URL: z.preprocess((v) => (v === '' ? undefined : (typeof v === 'string' ? v.replace(/\/+$/, '') : v)), z.string().url().optional()),
  // Sender line, e.g. Testflow <hello@testflow.com.ng>. Must parse; the domain must be
  // verified in Resend or every send is rejected (see docs/email-setup.md).
  EMAIL_FROM: z.preprocess(
    (val) => (val === '' ? undefined : val),
    z
      .string()
      .refine((val) => parseEmailFrom(val) !== null, 'Expected "Name <user@domain>" or "user@domain"')
      .optional(),
  ),
  RESEND_API_KEY: z.preprocess((val) => (val === '' ? undefined : val), z.string().optional()),

  GOOGLE_SAFE_BROWSING_KEY: z.string().optional(),
  // Continue with Google. All three together switch it on; none set means it stays off.
  GOOGLE_CLIENT_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  GOOGLE_REDIRECT_URI: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  // --- Centralized identity ---
  // Extra browser origins allowed to call the API (comma-separated), e.g. https://ads.testflow.com.ng
  ALLOWED_ORIGINS: z.string().optional(),
  // CSRF double-submit token: off | log (warn only) | enforce. Origin checking is always on.
  // Production enforces by default (the web clients already echo the token cookie);
  // set CSRF_TOKEN_MODE=log explicitly only as a temporary rollback.
  CSRF_TOKEN_MODE: z.enum(['off', 'log', 'enforce']).default(isProduction ? 'enforce' : 'log'),
  // Other-domain clients for the code+PKCE exchange: JSON [{"id":"x","redirectUris":["https://..."]}]
  AUTH_CLIENTS: z.string().optional(),
  // --- Ads Manager (testflow.com.ng/ads) ---
  ADS_CLIENT_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  ADS_JOBS_ENABLED: z.enum(['true', 'false']).default('true'),
  // Testflow for Everyone moved to Testflow Studio. 'true' opens its API again.
  EVERYONE_ENABLED: z.enum(['true', 'false']).default('false'),
  ADS_EVENT_SECRET: z.string().min(32).optional(),
  PAYMENT_PROVIDER: z.enum(['paystack', 'none']).default('paystack'),
  PAYSTACK_SECRET_KEY: z.string().optional(),
  ADS_PAYMENT_CALLBACK_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),

  // --- Advertising (provider selection + Google AdSense) ---
  // The internal Testflow Ads marketplace has its own switches; this only controls whether the
  // advertising eligibility service offers it as an option. Kept separate so a Google problem
  // can never take Testflow Ads down, and vice versa.
  ADVERTISING_TESTFLOW_ENABLED: z.enum(['true', 'false']).default('true'),
  GOOGLE_ADSENSE_ENABLED: z.enum(['true', 'false']).default('false'),
  // Public identifier (it ships in the page anyway). Not a secret, not a credential.
  GOOGLE_ADSENSE_PUBLISHER_ID: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().regex(/^ca-pub-\d{10,20}$/, 'Expected a publisher id like ca-pub-1234567890123456').optional(),
  ),
  // "placement:slotId" pairs, comma separated. e.g. content_feed:1234567890,desktop_sidebar:2345678901
  GOOGLE_ADSENSE_AD_UNITS: z.string().optional(),
  // Regional/marketing requirement for personalized advertising. Off by default: without a real
  // consent-management signal the backend only ever enforces a refusal, never infers one.
  GOOGLE_ADSENSE_REQUIRE_CONSENT: z.enum(['true', 'false']).default('false'),
  // AdSense Management API reporting. Off until OAuth credentials exist (see docs/advertising.md).
  GOOGLE_ADSENSE_REPORTING_ENABLED: z.enum(['true', 'false']).default('false'),
  // Approved placements. Empty allow list = the registry defaults. A sensitive placement can never
  // be enabled, whatever this says.
  ADVERTISING_PLACEMENTS_ENABLED: z.string().optional(),
  ADVERTISING_PLACEMENTS_DISABLED: z.string().optional(),
  AD_FREE_CALLBACK_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),

  // Cloudflare R2 object storage (S3-compatible). Optional at boot; required to upload files.
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_PUBLIC_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),

  // --- Library access + public course pages (see src/config/libraryAccess.js) ---
  // Canonical public site origin for course-page/sitemap/OG URLs. Falls back to CLIENT_URL.
  PUBLIC_SITE_URL: z.preprocess((v) => (v === '' ? undefined : (typeof v === 'string' ? v.replace(/\/+$/, '') : v)), z.string().url().optional()),
  LIBRARY_STUDENT_NOTE_UPLOADS: z.enum(['true', 'false']).default('true'),
  LIBRARY_PUBLIC_COURSE_PAGES: z.enum(['true', 'false']).default('true'),

  // --- Observability / database guards (all optional; safe defaults) ---
  // Sentry DSN enables forwarding captured errors to Sentry. Without it the
  // built-in ErrorEvent collection + structured logs are the error tracker.
  SENTRY_DSN: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  ERROR_TRACKING_ENABLED: z.enum(['true', 'false']).default('true'),
  RELEASE_SHA: z.preprocess((v) => (v === '' ? undefined : v), z.string().max(80).optional()),
  MONGO_MAX_POOL_SIZE: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1).max(200).default(20)),
  MONGO_MIN_POOL_SIZE: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(0).max(50).default(2)),
  MONGO_SERVER_SELECTION_TIMEOUT_MS: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1000).max(60000).default(8000)),
  MONGO_SOCKET_TIMEOUT_MS: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1000).max(300000).default(45000)),
  MONGO_QUERY_TIMEOUT_MS: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().min(1000).max(120000).default(15000)),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const env = parsed.data;

// JWT secrets: mandatory (and strong) in production. In dev/test, fall back to
// ephemeral secrets with a loud warning so the server runs out of the box.
let { JWT_ACCESS_SECRET, JWT_REFRESH_SECRET } = env;

if (!JWT_ACCESS_SECRET || !JWT_REFRESH_SECRET) {
  if (isProduction) {
    console.error(
      'JWT_ACCESS_SECRET and JWT_REFRESH_SECRET are required in production (min 32 chars each).',
    );
    process.exit(1);
  }
  JWT_ACCESS_SECRET = JWT_ACCESS_SECRET ?? 'dev-only-access-secret-change-me-0123456789';
  JWT_REFRESH_SECRET = JWT_REFRESH_SECRET ?? 'dev-only-refresh-secret-change-me-9876543210';
  console.warn(
    '[env] Using ephemeral development JWT secrets. Set JWT_ACCESS_SECRET and ' +
      'JWT_REFRESH_SECRET in your .env for stable sessions.',
  );
}

if (JWT_ACCESS_SECRET === JWT_REFRESH_SECRET) {
  console.error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different.');
  process.exit(1);
}

// Email misconfiguration must be loud at boot, not discovered when a student
// cannot reset their password. It does not stop the process: the API serving
// exams is worth more than failing closed over mail, and sends themselves
// throw in production when no provider is configured (email.service.js).
if (env.NODE_ENV !== 'test') {
  const email = assessEmailConfig(env);
  for (const error of email.errors) console.error(`[email] CONFIG ERROR: ${error}`);
  for (const warning of email.warnings) console.warn(`[email] CONFIG WARNING: ${warning}`);
}

export const config = Object.freeze({
  ...env,
  PUBLIC_SITE_URL: env.PUBLIC_SITE_URL ?? env.CLIENT_URL,
  JWT_ACCESS_SECRET,
  JWT_REFRESH_SECRET,
  isProduction,
  isTest: env.NODE_ENV === 'test',
});
