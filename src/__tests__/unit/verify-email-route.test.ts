/**
 * `POST /auth/verify-email` and the code that feeds it.
 *
 * The code is now the only way into the workspace for a new signup, so the
 * route has to refuse a wrong, spent or expired code without granting
 * anything, refuse guessing past a handful of tries, and never mint a code
 * that collides with someone else's live one.
 */
import express from 'express';
import request from 'supertest';

const sendVerificationCode = jest.fn(async () => true);
jest.mock('../../auth/resend-email', () => ({
  ...jest.requireActual('../../auth/resend-email'),
  sendEmailVerificationCode: (...args: unknown[]) => sendVerificationCode(...(args as [])),
}));
const grant = jest.fn<Promise<unknown>, unknown[]>(async () => ({}));
jest.mock('../../services/stripe', () => ({
  stripeService: { grantAdminTrial: (...args: unknown[]) => grant(...args) },
}));
jest.mock('../../services/mailerlite-subscribe', () => ({
  ...jest.requireActual('../../services/mailerlite-subscribe'),
  subscribeToMailerLite: jest.fn(async () => 'skipped'),
}));
jest.mock('../../services/calculator-first-decision', () => ({
  resolveCalculatorLead: jest.fn(async () => null),
  seedFirstDecisionFromLead: jest.fn(async () => 'no-lead'),
}));

let userId = 'user-1';
jest.mock('../../auth/middleware', () => ({
  ...jest.requireActual('../../auth/middleware'),
  authenticateUserAllowUnverifiedEmail: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: userId, email: 'new@example.com', tier: 'premium' };
    next();
  },
  authenticateForEmailVerification: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: userId, email: 'new@example.com', tier: 'premium' };
    next();
  },
}));

const prisma = {
  user: {
    findUnique: jest.fn<Promise<unknown>, unknown[]>(async () => null),
    create: jest.fn(async () => ({
      id: 'user-1',
      email: 'new@example.com',
      tier: 'premium',
      timeZone: 'UTC',
      emailVerified: false,
      createdAt: new Date(),
    })),
    update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
  privacySettings: { create: jest.fn(async () => ({})) },
  emailVerificationCode: {
    create: jest.fn<Promise<unknown>, unknown[]>(async () => ({})),
    deleteMany: jest.fn(async () => ({ count: 0 })),
    findFirst: jest.fn<Promise<unknown>, unknown[]>(async () => null),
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

const liveCode = () => ({ id: 'code-1', used: false, expiresAt: new Date(Date.now() + 60_000) });

/** The account as the route reads it: its pending flag, then what activation needs. */
function pendingAccount(pending: boolean) {
  prisma.user.findUnique.mockImplementation(async (args: unknown) => {
    const select = (args as { select?: Record<string, unknown> })?.select ?? {};
    if (select._count) {
      return {
        email: 'new@example.com',
        tier: 'premium',
        createdAt: new Date(),
        subscriptionStatus: 'inactive',
        acquisition: null,
        _count: { subscriptions: 0 },
      };
    }
    return { emailVerificationPending: pending };
  });
}

describe('POST /auth/verify-email', () => {
  const previousStripeKey = process.env.STRIPE_SECRET_KEY;

  beforeAll(() => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
  });

  afterAll(() => {
    if (previousStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = previousStripeKey;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    userId = `user-${Math.random()}`;
    pendingAccount(false);
    prisma.emailVerificationCode.findFirst.mockResolvedValue(null);
    prisma.emailVerificationCode.updateMany.mockResolvedValue({ count: 1 });
  });

  it('looks the code up within the signed-in account only', async () => {
    await request(buildApp()).post('/auth/verify-email').send({ code: ' 123456 ' });

    expect(prisma.emailVerificationCode.findFirst).toHaveBeenCalledWith({
      where: { code: '123456', userId },
    });
  });

  it('refuses a wrong code and grants nothing', async () => {
    const res = await request(buildApp()).post('/auth/verify-email').send({ code: '000000' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid verification code');
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });

  it('refuses an expired code', async () => {
    prisma.emailVerificationCode.findFirst.mockResolvedValue({ ...liveCode(), expiresAt: new Date(Date.now() - 1) });

    const res = await request(buildApp()).post('/auth/verify-email').send({ code: '123456' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Verification code has expired');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  // Two submits of one code race past the `used` read; only one claims it.
  it('refuses a code another request claimed first', async () => {
    prisma.emailVerificationCode.findFirst.mockResolvedValue(liveCode());
    prisma.emailVerificationCode.updateMany.mockResolvedValue({ count: 0 });

    const res = await request(buildApp()).post('/auth/verify-email').send({ code: '123456' });

    expect(res.status).toBe(400);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });

  /*
   * The flag is what makes checkout refuse the account, so it stays set until
   * the trial grant has finished. Clearing it first let a Checkout minted in
   * another tab, while the grant was still talking to Stripe, finish beside
   * the trial and bill twice.
   */
  it('starts the trial before it clears the pending flag', async () => {
    prisma.emailVerificationCode.findFirst.mockResolvedValue(liveCode());
    pendingAccount(true);

    const res = await request(buildApp()).post('/auth/verify-email').send({ code: '123456' });

    expect(res.status).toBe(200);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: userId },
      data: { emailVerified: true, emailVerificationPending: false },
    });
    expect(grant.mock.invocationCallOrder[0]).toBeLessThan(prisma.user.update.mock.invocationCallOrder[0]);
  });

  // The code is spent and the address proved; a retry could only be refused.
  it('still verifies the account when the activation fails', async () => {
    prisma.emailVerificationCode.findFirst.mockResolvedValue(liveCode());
    pendingAccount(true);
    grant.mockRejectedValueOnce(new Error('Stripe is down'));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(buildApp()).post('/auth/verify-email').send({ code: '123456' });
    quiet.mockRestore();

    expect(res.status).toBe(200);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: userId },
      data: { emailVerified: true, emailVerificationPending: false },
    });
  });

  it('just marks an account from before the code was required as verified', async () => {
    prisma.emailVerificationCode.findFirst.mockResolvedValue(liveCode());
    pendingAccount(false);

    const res = await request(buildApp()).post('/auth/verify-email').send({ code: '123456' });

    expect(res.status).toBe(200);
    expect(grant).not.toHaveBeenCalled();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: userId },
      data: { emailVerified: true, emailVerificationPending: false },
    });
  });

  it('stops guessing after ten tries per account in a code\'s lifetime', async () => {
    const app = buildApp();
    for (let i = 0; i < 10; i += 1) {
      expect((await request(app).post('/auth/verify-email').send({ code: '000000' })).status).toBe(400);
    }

    const res = await request(app).post('/auth/verify-email').send({ code: '000000' });

    expect(res.status).toBe(429);
  });
});

describe('sending a code', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    userId = 'user-1';
    prisma.user.findUnique.mockResolvedValue({ id: 'user-1', email: 'new@example.com', emailVerified: false });
    prisma.emailVerificationCode.findFirst.mockResolvedValue(null);
    prisma.emailVerificationCode.create.mockResolvedValue({});
  });

  it.each(['/auth/send-verification', '/auth/resend-verification'])(
    '%s waits a minute after the last code',
    async (path) => {
      prisma.emailVerificationCode.findFirst.mockResolvedValue({ id: 'recent' });

      const res = await request(buildApp()).post(path).send({});

      expect(res.status).toBe(429);
      expect(sendVerificationCode).not.toHaveBeenCalled();
    },
  );

  it('replaces the account\'s old codes with the new one', async () => {
    const res = await request(buildApp()).post('/auth/send-verification').send({});

    expect(res.status).toBe(200);
    expect(prisma.emailVerificationCode.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
    expect(sendVerificationCode).toHaveBeenCalledWith('new@example.com', expect.stringMatching(/^\d{6}$/));
  });

  // Codes are unique across accounts; a collision is drawn again, not a 500.
  it('draws again when a new code collides with a live one', async () => {
    prisma.emailVerificationCode.create
      .mockRejectedValueOnce(Object.assign(new Error('Unique constraint'), { code: 'P2002' }))
      .mockResolvedValueOnce({});

    const res = await request(buildApp()).post('/auth/send-verification').send({});

    expect(res.status).toBe(200);
    expect(prisma.emailVerificationCode.create).toHaveBeenCalledTimes(2);
    expect(sendVerificationCode).toHaveBeenCalledTimes(1);
  });
});
