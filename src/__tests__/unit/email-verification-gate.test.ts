/**
 * The verification code is required, not offered.
 *
 * A signup that has not entered its code is refused by every authenticated
 * route except the few it needs to get the code entered, and an account from
 * before the code was required — `emailVerified` false, nothing pending — is
 * left exactly as it was.
 */
import { Response, NextFunction } from 'express';
import {
  authenticateForEmailVerification,
  authenticateUser,
  authenticateUserAllowUnverifiedEmail,
  requireAuthAllowLapsedSubscription,
  AuthenticatedRequest,
} from '../../auth/middleware';
import { getPrismaClient } from '../../prisma-client';

jest.mock('../../auth/utils', () => ({
  verifyToken: jest.fn().mockReturnValue({ userId: 'user_1', email: 'new@example.com', tier: 'premium' }),
  extractTokenFromHeader: jest.fn().mockReturnValue('token_1'),
}));

jest.mock('../../prisma-client', () => ({ getPrismaClient: jest.fn() }));

function withAccount(fields: Record<string, unknown>) {
  (getPrismaClient as jest.Mock).mockReturnValue({
    user: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'user_1',
        email: 'new@example.com',
        tier: 'premium',
        isActive: true,
        subscriptionStatus: 'inactive',
        ...fields,
      }),
    },
  });
}

describe('the email verification gate', () => {
  let req: Partial<AuthenticatedRequest>;
  let res: Partial<Response>;
  let next: NextFunction;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    req = { headers: { authorization: 'Bearer token_1' } };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    next = jest.fn();
  });

  afterEach(() => jest.restoreAllMocks());

  it('refuses a signup still waiting on its code, with a 403 the pages can tell from a lost session', async () => {
    withAccount({ emailVerified: false, emailVerificationPending: true });

    await authenticateUser(req as AuthenticatedRequest, res as Response, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Verify your email address to continue.',
      code: 'EMAIL_NOT_VERIFIED',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('lets that signup reach the routes that get its code entered', async () => {
    withAccount({ emailVerified: false, emailVerificationPending: true });

    await authenticateUserAllowUnverifiedEmail(req as AuthenticatedRequest, res as Response, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
    expect(req.user).toEqual({ id: 'user_1', email: 'new@example.com', tier: 'premium' });
  });

  it('keeps billing reachable for it', async () => {
    withAccount({ emailVerified: false, emailVerificationPending: true });

    await requireAuthAllowLapsedSubscription(req as AuthenticatedRequest, res as Response, next);

    expect(next).toHaveBeenCalled();
  });

  /*
   * A paid signup that never entered its code and was then canceled. Refused
   * the code for being lapsed, and refused a renewal for being unverified, it
   * could do neither, so the code endpoints let a lapsed account through too.
   */
  it('lets a lapsed signup still waiting on its code reach the code endpoints', async () => {
    withAccount({ emailVerified: false, emailVerificationPending: true, subscriptionStatus: 'canceled' });

    await authenticateForEmailVerification(req as AuthenticatedRequest, res as Response, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it('keeps the lapsed refusal everywhere else', async () => {
    withAccount({ emailVerified: false, emailVerificationPending: true, subscriptionStatus: 'canceled' });

    await authenticateUserAllowUnverifiedEmail(req as AuthenticatedRequest, res as Response, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('leaves an unverified account from before the code was required alone', async () => {
    withAccount({ emailVerified: false, emailVerificationPending: false });

    await authenticateUser(req as AuthenticatedRequest, res as Response, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it('lets a verified account through', async () => {
    withAccount({ emailVerified: true, emailVerificationPending: false });

    await authenticateUser(req as AuthenticatedRequest, res as Response, next);

    expect(next).toHaveBeenCalled();
  });
});
