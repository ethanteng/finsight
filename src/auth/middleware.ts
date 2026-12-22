import { Request, Response, NextFunction } from 'express';
import { verifyToken, extractTokenFromHeader } from './utils';
import { getPrismaClient } from '../prisma-client';
import { blocksProductAccess } from '../services/subscription-refresh-eligibility';
import { adminEmails } from './admin-emails';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    tier: string;
  };
  headers: Request['headers'];
  body: any;
}

interface AuthenticateOptions {
  // Billing and renewal endpoints have to stay reachable after a subscription
  // lapses: a locked-out user cannot pay to come back if every authenticated
  // route rejects them first.
  allowLapsedSubscription?: boolean;
  // The verification endpoints themselves, and the few an account must reach
  // before it is verified. Everything else refuses an unverified address.
  allowUnverifiedEmail?: boolean;
}

/**
 * The refusal an unverified account gets from every route that does not opt
 * out. 403 rather than 401: the session is valid, and the pages that send a
 * 401 to sign-in would loop an unverified visitor through it forever.
 */
export const EMAIL_NOT_VERIFIED_CODE = 'EMAIL_NOT_VERIFIED';

export async function authenticateUser(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  await authenticate(req, res, next, {});
}

/**
 * The three verification-code endpoints: an unverified account, and one whose
 * subscription has lapsed as well. A paid signup that never entered its code
 * and was then canceled would otherwise be refused the code (lapsed) and
 * refused a renewal (unverified), with no way to fix either.
 */
export async function authenticateForEmailVerification(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  await authenticate(req, res, next, { allowUnverifiedEmail: true, allowLapsedSubscription: true });
}

/**
 * Authenticate an account whether or not its address is verified.
 *
 * Mount this only where an unverified account has to get through: reading its
 * own profile, sending and checking the code, signing out, and attaching a
 * calculator run at sign-in (which writes the run; the account still has to
 * verify to open it).
 */
export async function authenticateUserAllowUnverifiedEmail(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  await authenticate(req, res, next, { allowUnverifiedEmail: true });
}

interface AccountRefusal {
  status: number;
  body: { error: string; code?: string };
}

/**
 * Why an account may not use the product, or null when it may.
 *
 * Shared by session and API key authentication, so an account locked out of
 * the app is locked out of the API too.
 */
export function accountRefusal(
  user: { isActive: boolean; subscriptionStatus: string; emailVerificationPending: boolean } | null,
  options: AuthenticateOptions = {}
): AccountRefusal | null {
  if (!user || !user.isActive) {
    return { status: 401, body: { error: 'User not found or account deactivated' } };
  }

  // Check if subscription has expired (same treatment as failed payments).
  // Shared with the scheduled refresh gate, which is defined as the exact
  // complement of this set: a status blocked here but still refreshed only
  // wastes provider calls, whereas one admitted here but not refreshed shows
  // the user silently frozen figures. Keeping both off one list makes the
  // second case unrepresentable.
  if (blocksProductAccess(user.subscriptionStatus) && !options.allowLapsedSubscription) {
    return { status: 401, body: { error: 'Subscription expired. Please renew to continue.' } };
  }

  // Every signup proves its address by code (or by an emailed calculator
  // link) before the workspace opens. This is what makes that step required
  // rather than a page a visitor can navigate past. Keyed on the pending
  // flag, not on `emailVerified`: accounts from before the step was required
  // never had to verify and are left as they were.
  if (user.emailVerificationPending && !options.allowUnverifiedEmail) {
    return {
      status: 403,
      body: { error: 'Verify your email address to continue.', code: EMAIL_NOT_VERIFIED_CODE },
    };
  }

  return null;
}

async function authenticate(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  options: AuthenticateOptions
): Promise<void> {
  try {
    console.log('🔐 authenticateUser called');
    const token = extractTokenFromHeader(req.headers.authorization);
    console.log('🔐 Token extracted:', token ? 'yes' : 'no');
    
    if (!token) {
      console.log('🔐 No token provided');
      res.status(401).json({ error: 'No token provided' });
      return;
    }

    const payload = verifyToken(token);
    console.log('🔐 Token verified:', payload ? 'yes' : 'no');
    if (!payload) {
      console.log('🔐 Invalid or expired token');
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    console.log('🔐 Payload userId:', payload.userId);
    console.log('🔐 Payload userId type:', typeof payload.userId, 'length:', payload.userId.length, 'contains dlf:', payload.userId.includes('dlf'), 'contains d1f:', payload.userId.includes('d1f'));

    // Verify user still exists and is active
    const prisma = getPrismaClient();
    const user = await prisma.user.findUnique({
      where: { id: payload.userId }
    });

    console.log('🔐 User found:', user ? 'yes' : 'no');

    const refusal = accountRefusal(user, options);
    if (refusal) {
      console.log('🔐 Account refused:', refusal.body.error);
      res.status(refusal.status).json(refusal.body);
      return;
    }

    // Attach user to request
    req.user = {
      id: payload.userId,
      email: user!.email,
      tier: user!.tier
    };

    // Identify the user by id, not by logging the object — it carries their email.
    console.log('🔐 req.user set:', req.user.id, `(tier ${req.user.tier})`);

    next();
  } catch (error) {
    console.error('🔐 Authentication middleware error:', error);
    res.status(500).json({ error: 'Authentication error' });
  }
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  console.log('🔒 requireAuth called');
  // authenticateUser is async, so we need to await it
  await authenticateUser(req, res, next);
}

/**
 * Authenticate without rejecting a lapsed subscriber.
 *
 * Mount this only on routes a canceled user must reach to resubscribe —
 * reading their own subscription status and opening the billing portal.
 * Checkout stays on optionalAuth so anonymous marketing checkouts keep
 * working; a Bearer token there is enough to reuse their Stripe customer.
 * Everything the subscription actually pays for keeps using requireAuth.
 */
export async function requireAuthAllowLapsedSubscription(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  console.log('🔒 requireAuthAllowLapsedSubscription called');
  // Billing stays reachable for an unverified address too, for the same reason
  // it stays reachable for a lapsed one: managing what you pay for must never
  // sit behind another step.
  await authenticate(req, res, next, { allowLapsedSubscription: true, allowUnverifiedEmail: true });
}

export function optionalAuth(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  // This middleware doesn't block the request if no user is present
  // It just populates req.user if a valid token is provided
  const token = extractTokenFromHeader(req.headers.authorization);

  // Never log the request headers, the raw token, or any part of it. This
  // middleware is mounted on every route, so a header dump here writes a live
  // Bearer JWT (and the session cookies) into the platform logs on every
  // authenticated request — anyone with log access could replay them until they
  // expire. Whether a token was presented is the only part worth recording.
  console.log('OptionalAuth middleware - bearer token present:', token ? 'yes' : 'no');
  
  if (token) {
    // verifyToken throws when JWT_SECRET is unset/public in production (resolved
    // outside its jwt.verify catch). This middleware is mounted on every route, so
    // an uncaught throw would turn a misconfiguration into an unhandled crash on
    // any request that merely presents a Bearer token.
    let payload: ReturnType<typeof verifyToken>;
    try {
      payload = verifyToken(token);
    } catch (error) {
      console.error('OptionalAuth middleware error:', error);
      res.status(500).json({ error: 'Authentication error' });
      return;
    }
    // userId, not the whole payload: the claims carry the user's email address.
    console.log('OptionalAuth middleware - token verified for user:', payload ? payload.userId : 'no');
    if (payload) {
      (req as AuthenticatedRequest).user = {
        id: payload.userId,
        email: payload.email,
        tier: payload.tier
      };
      console.log('OptionalAuth middleware - user set:', payload.userId, `(tier ${payload.tier})`);
    } else {
      console.log('OptionalAuth middleware - token verification failed');
    }
  } else {
    console.log('OptionalAuth middleware - no token found');
    // Explicitly clear req.user when no token is provided
    (req as any).user = undefined;
  }
  
  next();
} 

export async function adminAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  // First, ensure user is authenticated
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required for admin access' });
    return;
  }

  // Get allowed admin emails from environment variable
  const allowedAdminEmails = adminEmails();
  
  if (allowedAdminEmails.length === 0) {
    console.warn('ADMIN_EMAILS environment variable not set - admin access disabled');
    res.status(403).json({ error: 'Admin access not configured' });
    return;
  }

  // Check if user's email is in the allowed list
  const userEmail = req.user.email.toLowerCase();
  if (!allowedAdminEmails.includes(userEmail)) {
    console.warn(`Admin access denied for email: ${req.user.email}`);
    res.status(403).json({ error: 'Admin access denied' });
    return;
  }

  /*
   * An allowed address is not enough on its own. The admin routes trust the
   * email the global `optionalAuth` copied out of the JWT, so an operator
   * address that has no account yet could be registered by anyone and used
   * at once. Read the account: it must exist, be active, and have proved its
   * address — a registration under an operator address stays pending until
   * the code mailed to that address is entered, which only the operator can do.
   */
  try {
    const account = await getPrismaClient().user.findUnique({
      where: { id: req.user.id },
      select: { email: true, isActive: true, emailVerificationPending: true }
    });
    if (!account || !account.isActive || account.email.toLowerCase() !== userEmail) {
      res.status(401).json({ error: 'User not found or account deactivated' });
      return;
    }
    if (account.emailVerificationPending) {
      res.status(403).json({
        error: 'Verify your email address to continue.',
        code: EMAIL_NOT_VERIFIED_CODE,
      });
      return;
    }
  } catch (error) {
    console.error('Admin authentication error:', error);
    res.status(500).json({ error: 'Authentication error' });
    return;
  }

  console.log(`Admin access granted for email: ${req.user.email}`);
  next();
}

export async function requireSubscriptionAccess(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    // First, ensure user is authenticated
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    // Check subscription status using Stripe service
    const { stripeService } = await import('../services/stripe');
    const subscriptionStatus = await stripeService.getUserSubscriptionStatus(req.user.id);
    
    if (subscriptionStatus.accessLevel !== 'full') {
      res.status(403).json({ 
        error: 'Access denied',
        message: subscriptionStatus.message,
        status: subscriptionStatus.status,
        upgradeRequired: subscriptionStatus.upgradeRequired
      });
      return;
    }

    next();
  } catch (error) {
    console.error('Subscription access check error:', error);
    res.status(500).json({ error: 'Failed to verify subscription access' });
  }
} 