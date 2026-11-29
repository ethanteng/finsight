import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';

/**
 * A new no-card account gets exactly what "Convert to trial" in the admin
 * panel does, with the picker's 30-day default, started by the server rather
 * than by an admin — once the address is proved. For most signups that is the
 * verification code, so the grant runs in `POST /auth/verify-email`; a signup
 * whose emailed calculator link already proved the address gets it at
 * registration. Either way the grant finishes before the response so the
 * client's first billing fetch sees the trial, and Stripe can never fail the
 * request it runs in.
 */

const trials = {
  grant: jest.fn<Promise<unknown>, unknown[]>(async () => ({ status: 'trialing' })),
};
const leads = {
  resolve: jest.fn<Promise<unknown>, unknown[]>(async () => null),
  seed: jest.fn(async () => 'no-lead'),
};

jest.mock('../../services/stripe', () => ({
  stripeService: {
    grantAdminTrial: (...args: unknown[]) => trials.grant(...(args as [])),
    linkCheckoutSessionToUser: jest.fn(async () => ({ linked: true })),
  },
}));
jest.mock('../../services/mailerlite-subscribe', () => ({
  ...jest.requireActual('../../services/mailerlite-subscribe'),
  subscribeToMailerLite: jest.fn(async () => 'subscribed'),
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
  createdAt: new Date('2026-10-06T05:00:00.000Z'),
};

/** Whether verification finds the account still waiting on its code. */
let pending = true;

/** The account as `activateVerifiedSignup` reads it once the code is in. */
const account = {
  email: 'new@example.com',
  tier: 'premium',
  createdAt: created.createdAt,
  subscriptionStatus: 'inactive',
  acquisition: { source: 'direct_or_unknown' },
  _count: { subscriptions: 0 },
};

const prisma = {
  user: {
    findUnique: jest.fn<Promise<unknown>, [{ select?: Record<string, unknown> }]>(async () => null),
    create: jest.fn(async (args: { data: { email: string } }) => ({ ...created, email: args.data.email })),
    update: jest.fn(async () => created),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
  privacySettings: { create: jest.fn(async () => ({})) },
  emailVerificationCode: {
    create: jest.fn(async () => ({})),
    deleteMany: jest.fn(async () => ({ count: 0 })),
    findFirst: jest.fn<Promise<unknown>, unknown[]>(async () => ({
      id: 'code-1',
      used: false,
      expiresAt: new Date(Date.now() + 60_000),
    })),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
};
jest.mock('../../prisma-client', () => ({ getPrismaClient: () => prisma }));

function buildApp() {
  const router = require('../../auth/routes').default;
  const app = express();
  app.use(express.json());
  app.use('/auth', router);
  return app;
}

const DAY = 24 * 60 * 60 * 1000;

function register(body: Record<string, unknown>) {
  return request(buildApp())
    .post('/auth/register')
    .send({ email: 'new@example.com', password: 'Password1', ...body });
}

function verify() {
  return request(buildApp()).post('/auth/verify-email').send({ code: '123456' });
}

describe('registration and the signup trial', () => {
  const ENV = ['STRIPE_SECRET_KEY'] as const;
  const previous = new Map<string, string | undefined>();

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const name of ENV) previous.set(name, process.env[name]);
    process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
    // Registration's existence check finds nobody; verification finds the
    // new account still pending, and the activation read finds it no-card.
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
    jest.restoreAllMocks();
  });

  it('holds a plain no-card signup\'s trial until the code is entered', async () => {
    const res = await register({});

    expect(res.status).toBe(201);
    expect(res.body.emailVerificationPending).toBe(true);
    expect(trials.grant).not.toHaveBeenCalled();
  });

  it('converts the signup to a 30-day trial when its code is entered', async () => {
    const before = Date.now();
    const res = await verify();
    const after = Date.now();

    expect(res.status).toBe(200);
    // Awaited before the 200, so the grant has finished by the time we return.
    expect(trials.grant).toHaveBeenCalledTimes(1);
    const [params] = trials.grant.mock.calls[0] as [{ userId: string; trialEndsAt: Date }];
    expect(params.userId).toBe('user-1');
    expect(params.trialEndsAt.getTime()).toBeGreaterThanOrEqual(before + 30 * DAY);
    expect(params.trialEndsAt.getTime()).toBeLessThanOrEqual(after + 30 * DAY);
  });

  // An account from before the code was required has nothing waiting on it.
  it('grants nothing to an account that was not waiting on its code', async () => {
    pending = false;

    const res = await verify();

    expect(res.status).toBe(200);
    expect(trials.grant).not.toHaveBeenCalled();
  });

  it('starts a trial at registration when an emailed calculator link proved the address', async () => {
    leads.resolve.mockResolvedValueOnce({
      kind: 'coast-fire',
      lead: { email: 'new@example.com', tokenDisclosed: false },
    });

    const res = await register({ calculatorRef: 'd'.repeat(48) });

    expect(res.status).toBe(201);
    expect(trials.grant).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }));
  });

  it('waits for the code on a run the calculator page handed over', async () => {
    leads.resolve.mockResolvedValueOnce({
      kind: 'coast-fire',
      lead: { email: 'new@example.com', tokenDisclosed: true },
    });

    const res = await register({ calculatorRef: 'd'.repeat(48), acceptsFirstDecisionHandoff: true });

    expect(res.status).toBe(201);
    expect(trials.grant).not.toHaveBeenCalled();
  });

  // The checkout already made a subscription; a second would bill beside it.
  it('leaves a paid checkout signup alone, at registration and at verification', async () => {
    await register({ stripeSessionId: 'cs_test_123', tier: 'premium' });
    expect(trials.grant).not.toHaveBeenCalled();

    prisma.user.findUnique.mockImplementation(async (args) => {
      if (args?.select?._count) return { ...account, subscriptionStatus: 'active', _count: { subscriptions: 1 } };
      if (args?.select?.emailVerificationPending) return { emailVerificationPending: true };
      return null;
    });
    const res = await verify();

    expect(res.status).toBe(200);
    expect(trials.grant).not.toHaveBeenCalled();
  });

  it('does nothing when Stripe is not configured', async () => {
    delete process.env.STRIPE_SECRET_KEY;

    const res = await verify();

    expect(res.status).toBe(200);
    expect(trials.grant).not.toHaveBeenCalled();
  });

  // A failed grant leaves the account Admin Created; verifying must not notice.
  it('still verifies the account when Stripe refuses the trial', async () => {
    trials.grant.mockRejectedValueOnce(new Error('Stripe is down'));

    const res = await verify();

    expect(res.status).toBe(200);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Signup trial not started for user user-1'),
      expect.any(Error)
    );
  });

  // An unknown tier has no Stripe price, so the grant would throw and leave
  // the account open-ended. Refused up front, as PUT /profile does.
  it('refuses a tier with no Stripe price before creating the account', async () => {
    const res = await register({ tier: 'free' });

    expect(res.status).toBe(400);
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(trials.grant).not.toHaveBeenCalled();
  });

  /*
   * Each signup now costs Stripe calls. Isolate the router so this case reads
   * the production default (20) rather than the raised test-suite ceiling, and
   * use its own forwarded address so it does not share a window with the
   * other cases on the socket address.
   */
  it('stops a single caller after 20 attempts in the window', async () => {
    const previousLimit = process.env.REGISTER_RATE_LIMIT;
    process.env.REGISTER_RATE_LIMIT = '20';
    let router: express.Router;
    jest.isolateModules(() => {
      router = require('../../auth/routes').default;
    });
    if (previousLimit === undefined) delete process.env.REGISTER_RATE_LIMIT;
    else process.env.REGISTER_RATE_LIMIT = previousLimit;

    const app = express();
    app.use(express.json());
    app.use('/auth', router!);

    const attempt = () => request(app)
      .post('/auth/register')
      .set('X-Forwarded-For', '203.0.113.9')
      .send({ email: 'new@example.com' });

    for (let i = 0; i < 20; i += 1) {
      expect((await attempt()).status).toBe(400);
    }
    const res = await attempt();

    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/Too many signup attempts/);
  });
});
