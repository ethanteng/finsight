/*
 * Keeps a developer's real service keys out of the Jest suites.
 *
 * Two things load env files during a test run, both when a module is first
 * imported: `src/instrument.ts` reads `.env.local`, and the Prisma client reads
 * `.env`. Neither replaces a variable that is already set, even to an empty
 * string. So the setup files call this before any application code loads, and
 * a key in either file has nowhere to land.
 *
 * It exists because a local integration run once signed test users up against
 * the live Stripe account.
 */

type Env = Record<string, string | undefined>;

/**
 * Services a test could change something in: billing, email, the mailing list,
 * analytics, brokerage and bank connections. A value here survives only if it
 * is plainly a fake (`test…`, which is what CI sets), wherever it came from.
 */
const WRITE_KEYS = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'RESEND_API_KEY',
  'MAILER_LITE_API_KEY',
  'SENTRY_DSN',
  'GA4_API_SECRET',
  'SNAPTRADE_CLIENT_ID',
  'SNAPTRADE_CONSUMER_KEY',
  'SNAPTRADE_CLIENT_ID_PROD',
  'SNAPTRADE_CONSUMER_KEY_PROD',
  'PLAID_CLIENT_ID_PROD',
  'PLAID_SECRET_PROD',
] as const;

/**
 * Filled in only when the command's own environment (or `.env.test`) left them
 * unset. CI passes real OpenAI, FRED and search keys on purpose, and those
 * still get through.
 */
const DEFAULTS: Record<string, string> = {
  PLAID_CLIENT_ID: 'test_client_id',
  PLAID_SECRET: 'test_secret',
  PLAID_MODE: 'sandbox',
  SNAPTRADE_MODE: 'sandbox',
  // The integration setup refuses to run without one.
  OPENAI_API_KEY: 'test-openai-key',
  ANTHROPIC_API_KEY: '',
  GEMINI_API_KEY: '',
  GOOGLE_AI_API_KEY: '',
  STRIPE_PUBLISHABLE_KEY: '',
  FRED_API_KEY: '',
  SEARCH_API_KEY: '',
  TIINGO_API_KEY: '',
  MASSIVE_API_KEY: '',
  POLYGON_API_KEY: '',
  FMP_API_KEY: '',
  RENTCAST_API_KEY: '',
  GA4_BIGQUERY_SERVICE_ACCOUNT_JSON: '',
  GOOGLE_APPLICATION_CREDENTIALS_JSON: '',
};

export function blockRealServiceKeys(env: Env = process.env): void {
  for (const key of WRITE_KEYS) {
    if (!env[key]?.startsWith('test')) env[key] = '';
  }
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (env[key] === undefined) env[key] = value;
  }
  assertNoLiveStripeKey(env);
}

/** Names the variable, never its value. */
export function assertNoLiveStripeKey(env: Env = process.env): void {
  const live = Object.keys(env).filter(key => /^\s*["']?(sk|rk)_live/.test(env[key] ?? ''));
  if (live.length > 0) {
    throw new Error(
      `Refusing to run tests with a live Stripe key in ${live.join(', ')}. ` +
      'See src/__tests__/setup/service-key-guard.ts.'
    );
  }
}
