import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { config } from 'dotenv';
import { assertNoLiveStripeKey, blockRealServiceKeys } from '../setup/service-key-guard';

type Env = Record<string, string | undefined>;

describe('service key guard', () => {
  it('leaves an env file loaded afterwards nothing to fill in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'service-key-guard-'));
    try {
      const path = join(dir, '.env.local');
      writeFileSync(path, [
        'STRIPE_SECRET_KEY=sk_live_fake',
        'RESEND_API_KEY=re_fake',
        'MAILER_LITE_API_KEY=ml_fake',
        'SENTRY_DSN=https://fake@sentry.invalid/1',
        'PLAID_MODE=production',
        'PLAID_SECRET_PROD=plaid_fake',
        'SNAPTRADE_CONSUMER_KEY=snaptrade_fake',
        'OPENAI_API_KEY=sk-proj-fake',
        'ANTHROPIC_API_KEY=sk-ant-fake',
        'UNRELATED=loaded',
      ].join('\n'));

      const env: Env = {};
      blockRealServiceKeys(env);
      config({ path, processEnv: env as Record<string, string>, quiet: true });

      expect(env).toMatchObject({
        STRIPE_SECRET_KEY: '',
        RESEND_API_KEY: '',
        MAILER_LITE_API_KEY: '',
        SENTRY_DSN: '',
        PLAID_MODE: 'sandbox',
        PLAID_SECRET_PROD: '',
        SNAPTRADE_CONSUMER_KEY: '',
        OPENAI_API_KEY: 'test-openai-key',
        ANTHROPIC_API_KEY: '',
        UNRELATED: 'loaded', // the file really was read
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blanks real keys for services that write, even when exported in the shell', () => {
    const env: Env = { STRIPE_SECRET_KEY: 'sk_live_fake', RESEND_API_KEY: 're_fake' };
    blockRealServiceKeys(env);
    expect(env.STRIPE_SECRET_KEY).toBe('');
    expect(env.RESEND_API_KEY).toBe('');
  });

  it('keeps what CI sets', () => {
    const ci = {
      RESEND_API_KEY: 'test-resend-key',
      PLAID_CLIENT_ID: 'test_client_id',
      PLAID_SECRET: 'test_secret',
      OPENAI_API_KEY: 'sk-from-ci-secrets',
      FRED_API_KEY: 'fred-from-ci-secrets',
      SEARCH_API_KEY: 'search-from-ci-secrets',
      MASSIVE_API_KEY: 'test_massive_key',
    };
    const env: Env = { ...ci };
    blockRealServiceKeys(env);
    expect(env).toMatchObject(ci);
  });

  it.each(['sk_live_fake', 'rk_live_fake'])('refuses to run with %s still set, without printing it', value => {
    expect(() => assertNoLiveStripeKey({ OTHER_STRIPE_KEY: value })).toThrow(/OTHER_STRIPE_KEY/);
    expect(() => assertNoLiveStripeKey({ OTHER_STRIPE_KEY: value })).not.toThrow(new RegExp(value));
  });

  it('is applied to this suite', () => {
    expect(process.env.STRIPE_SECRET_KEY).toBe('');
  });
});
