import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';

/**
 * What a new account does to the marketing list.
 *
 * A no-card account joins the trial group (and the group of the page it came
 * from) as soon as its address is proved, rather than waiting for the 3am sync
 * in `mailerlite-sync`. For most signups that proof is the verification code,
 * so the join happens in `POST /auth/verify-email`, reading the origin
 * registration recorded. Registration itself joins only when an emailed
 * calculator link already proved the address. A signup that never verifies
 * never reaches the list, which is the point: those were the spam signups.
 */

const list = {
  subscribe: jest.fn<Promise<'subscribed' | 'skipped' | 'failed'>, unknown[]>(
    async () => 'subscribed',
  ),
};
const leads = {
  resolve: jest.fn<Promise<unknown>, unknown[]>(async () => null),
  seed: jest.fn(async () => 'no-lead'),
};

jest.mock('../../services/mailerlite-subscribe', () => ({
  ...jest.requireActual('../../services/mailerlite-subscribe'),
  subscribeToMailerLite: (...args: unknown[]) => list.subscribe(...(args as [])),
}));
jest.mock('../../services/calculator-first-decision', () => ({
  resolveCalculatorLead: (...args: unknown[]) => leads.resolve(...(args as [])),
  seedFirstDecisionFromLead: (...args: unknown[]) => leads.seed(...(args as [])),
}));
jest.mock('../../auth/resend-email', () => ({
  ...jest.requireActual('../../auth/resend-email'),
  sendEmailVerificationCode: jest.fn(async () => true),
}));
jest.mock('../../auth/middleware', () => ({
  ...jest.requireActual('../../auth/middleware'),
  authenticateUserAllowUnverifiedEmail: (
    req: { user?: unknown },
    _res: unknown,
    next: () => void,
  ) => {
    req.user = { id: 'user-1', email: 'new@example.com', tier: 'premium' };
    next();
  },
  authenticateForEmailVerification: (
    req: { user?: unknown },
    _res: unknown,
    next: () => void,
  ) => {
    req.user = { id: 'user-1', email: 'new@example.com', tier: 'premium' };
    next();
  },
}));

const created = {
  id: 'user-1',
  email: 'new@example.com',
  tier: 'premium',
  timeZone: 'UTC',
  emailVerified: false,
  createdAt: new Date('2026-09-17T05:00:00.000Z'),
};

/** The account as `activateVerifiedSignup` reads it once the code is in. */
let account: Record<string, unknown>;
/** Whether verification finds the account still waiting on its code. */
let pending = true;
function noCardAccount(source = 'direct_or_unknown') {
  return {
    email: 'new@example.com',
    tier: 'premium',
    createdAt: created.createdAt,
    subscriptionStatus: 'inactive',
    acquisition: { source },
    _count: { subscriptions: 0 },
  };
}

const prisma = {
  user: {
    findUnique: jest.fn<Promise<unknown>, [{ select?: Record<string, unknown> }]>(async () => null),
    create: jest.fn(async (args: { data: { emailVerified: boolean } }) => ({
      ...created,
      emailVerified: args.data.emailVerified,
    })),
    update: jest.fn(async () => created),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
  privacySettings: { create: jest.fn(async () => ({})) },
  emailVerificationCode: {
    create: jest.fn(async () => ({})),
    deleteMany: jest.fn(async () => ({ count: 0 })),
    findFirst: jest.fn(async () => ({ id: 'code-1', used: false, expiresAt: new Date(Date.now() + 60_000) })),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
};
jest.mock('../../prisma-client', () => ({ getPrismaClient: () => prisma }));

const GROUPS = {
  MAILER_LITE_TRIAL_GROUP_ID: 'trial-group',
  MAILER_LITE_RETIREMENT_GROUP_ID: 'retirement-group',
  MAILER_LITE_COAST_FIRE_GROUP_ID: 'coast-fire-group',
  MAILER_LITE_CASH_FLOW_GROUP_ID: 'cash-flow-group',
};

function buildApp() {
  const router = require('../../auth/routes').default;
  const app = express();
  app.use(express.json());
  app.use('/auth', router);
  return app;
}

/** The subscribe is fired after the response and never awaited by the route. */
const settle = () => new Promise(resolve => setImmediate(resolve));

function register(body: Record<string, unknown>) {
  return request(buildApp())
    .post('/auth/register')
    .send({ email: 'new@example.com', password: 'Password1', ...body });
}

async function verifyAs(source?: string) {
  if (source) account = noCardAccount(source);
  const res = await request(buildApp()).post('/auth/verify-email').send({ code: '123456' });
  await settle();
  return res;
}

/** The single `groups` array the route asked MailerLite for. */
function subscribedGroups(): string[] {
  const [params] = list.subscribe.mock.calls[0] as [{ groups: string[] }];
  return params.groups;
}

describe('registration and the marketing list', () => {
  const previous = new Map<string, string | undefined>();

  beforeEach(() => {
    jest.clearAllMocks();
    for (const [name, value] of Object.entries(GROUPS)) {
      previous.set(name, process.env[name]);
      process.env[name] = value;
    }
    account = noCardAccount();
    pending = true;
    prisma.user.findUnique.mockImplementation(async (args) => {
      if (args?.select?._count) return account;
      if (args?.select?.emailVerificationPending) return { emailVerificationPending: pending };
      return null;
    });
  });

  afterEach(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    previous.clear();
  });

  it('keeps a signup off the list until its code is entered', async () => {
    const res = await register({ signupOrigin: 'retirement_calculator' });
    await settle();

    expect(res.status).toBe(201);
    expect(list.subscribe).not.toHaveBeenCalled();
  });

  it('puts a plain no-card signup in the trial group when its code is entered', async () => {
    const res = await verifyAs('direct_or_unknown');

    expect(res.status).toBe(200);
    expect(list.subscribe).toHaveBeenCalledTimes(1);
    expect(subscribedGroups()).toEqual(['trial-group']);
    const [params] = list.subscribe.mock.calls[0] as [{ email: string; fields: Record<string, unknown> }];
    expect(params.email).toBe('new@example.com');
    // Field names the nightly sync already writes, so tonight's run updates
    // these rather than leaving a second set beside them.
    expect(params.fields).toEqual({ current_tier: 'premium', user_created_at: '2026-09-17' });
  });

  it('adds the retirement group for a signup that continued from that calculator', async () => {
    await verifyAs('retirement_calculator');

    expect(subscribedGroups()).toEqual(['trial-group', 'retirement-group']);
  });

  it('adds the Coast FIRE group for a signup that continued from that calculator', async () => {
    await verifyAs('coast_fire_calculator');

    expect(subscribedGroups()).toEqual(['trial-group', 'coast-fire-group']);
  });

  it('adds the cash-flow group for a signup that continued from the forecast page', async () => {
    await verifyAs('cash_flow_forecast');

    expect(subscribedGroups()).toEqual(['trial-group', 'cash-flow-group']);
  });

  /*
   * The page CTA carries no token — nothing was emailed — so the origin is the
   * only attribution that arrival has, and it arrives unverified in a request
   * body. Registration allowlists it before recording it; an unrecognized one
   * is recorded as `direct_or_unknown` and reads as "no calculator" here.
   */
  it('falls back to the trial group alone for an origin it does not recognize', async () => {
    await verifyAs('some_other_page');

    expect(subscribedGroups()).toEqual(['trial-group']);
  });

  it('joins at registration when an emailed link proved the address, believing the lead over the body', async () => {
    leads.resolve.mockResolvedValueOnce({
      kind: 'coast-fire',
      lead: { email: 'new@example.com', tokenDisclosed: false },
    });

    await register({
      calculatorRef: 'd'.repeat(48),
      signupOrigin: 'retirement_calculator',
    });
    await settle();

    expect(subscribedGroups()).toEqual(['trial-group', 'coast-fire-group']);
  });

  /*
   * The trial group exists to convert someone who has not paid. A customer who
   * just completed checkout is left to the nightly sync and its all-users group.
   */
  it('leaves a paid checkout signup to the nightly sync', async () => {
    await register({ stripeSessionId: 'cs_test_123', tier: 'premium' });
    await settle();
    account = { ...noCardAccount(), subscriptionStatus: 'active', _count: { subscriptions: 1 } };
    await verifyAs();

    expect(list.subscribe).not.toHaveBeenCalled();
  });

  it('joins nothing for an account that was not waiting on its code', async () => {
    pending = false;

    const res = await verifyAs('retirement_calculator');

    expect(res.status).toBe(200);
    expect(list.subscribe).not.toHaveBeenCalled();
  });

  it('still verifies the account when the list refuses the address', async () => {
    list.subscribe.mockResolvedValueOnce('failed');

    const res = await verifyAs('direct_or_unknown');

    expect(res.status).toBe(200);
  });

  it('skips a group whose id is not configured rather than sending an empty one', async () => {
    delete process.env.MAILER_LITE_TRIAL_GROUP_ID;

    await verifyAs('retirement_calculator');

    expect(subscribedGroups()).toEqual(['retirement-group']);
  });

  /*
   * With nothing configured there is no group to join, and subscribing anyway
   * would add a no-group subscriber that the nightly sync was going to add
   * regardless — an API call, and a list entry, for no difference.
   */
  it('does not call MailerLite at all when no group is configured', async () => {
    for (const name of Object.keys(GROUPS)) delete process.env[name];

    const res = await verifyAs('retirement_calculator');

    expect(res.status).toBe(200);
    expect(list.subscribe).not.toHaveBeenCalled();
  });
});
