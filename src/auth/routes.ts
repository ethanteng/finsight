import { Router, Request, Response } from 'express';
import { getPrismaClient } from '../prisma-client';
import { recordSignupAcquisition } from '../services/product-milestones';
import { 
  hashPassword, 
  generateToken, 
  validateUserCredentials,
  validateEmail,
  validatePassword,
  verifyToken
} from './utils';
import {
  authenticateForEmailVerification,
  authenticateUser,
  authenticateUserAllowUnverifiedEmail,
  AuthenticatedRequest,
} from './middleware';
import { isAdminOperatorEmail } from './admin-emails';
import { 
  sendEmailVerificationCode, 
  sendPasswordResetEmail, 
  generateRandomCode, 
  generateRandomToken 
} from './resend-email';
import { sendContactEmail } from './resend-email';
import { screenContactSubmission } from './contact-form';
import { stripeService } from '../services/stripe';
import { SubscriptionTier } from '../types/stripe';
import { createFixedWindowRateLimit, positiveIntFromEnv } from '../routes/fixed-window-rate-limit';
import { isValidTimeZone, normalizeTimeZone } from '../domain/time-zone';
import {
  attachCalculatorLeadToAccount,
  resolveCalculatorLead,
  seedFirstDecisionFromLead,
} from '../services/calculator-first-decision';
import {
  normalizeSignupOrigin,
  signupGroupIds,
  subscribeToMailerLite,
  type SignupOrigin,
} from '../services/mailerlite-subscribe';

const router = Router();
const prisma = getPrismaClient();

/**
 * Fire-and-forget list join for a no-card account. Callers invoke this once
 * the address is proved: at registration when an emailed calculator link
 * proved it, otherwise when the code is entered. Skips entirely when every
 * group id is unset, so an unconfigured trial group does not create a
 * no-group subscriber ahead of the nightly sync that would have added it.
 */
function enqueueTrialSignupMailerLite(params: {
  email: string;
  tier: string;
  createdAt: Date;
  origin: SignupOrigin | null;
}): void {
  const groups = signupGroupIds(params.origin);
  if (groups.length === 0) {
    return;
  }

  void subscribeToMailerLite({
    email: params.email,
    groups,
    // Names the nightly sync already writes, so tonight's run updates these
    // rather than leaving a second set of fields beside them.
    fields: {
      current_tier: params.tier,
      user_created_at: params.createdAt.toISOString().split('T')[0],
    },
  }).then((outcome) => {
    if (outcome === 'failed') {
      console.warn(`New account not added to MailerLite: ${params.email}`);
    }
  }).catch((error) => {
    console.warn('MailerLite subscribe rejected:', error);
  });
}

/**
 * Exactly what "Convert to trial" in the admin panel does, with the picker's
 * default end date, so a new no-card account does not wait for someone to
 * click it.
 *
 * Awaited before the response it precedes — but caught, so Stripe can never
 * fail that request. Fire-and-forget after the response left a window where
 * the account was still Admin Created (`upgradeAction: checkout`) while the
 * grant was in flight. The header caches that action for the session, and
 * `/subscribe` can mint a Checkout Session before the trial row exists;
 * finishing that Checkout beside the trial would bill twice. Finishing the
 * grant first means the first subscription-status fetch already sees
 * `billing_portal` (or Admin Created if Stripe refused).
 */
async function startSignupTrial(userId: string): Promise<void> {
  if (!process.env.STRIPE_SECRET_KEY) {
    return;
  }
  try {
    await stripeService.grantAdminTrial({
      userId,
      trialEndsAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
  } catch (error) {
    console.error(`Signup trial not started for user ${userId}:`, error);
  }
}

/**
 * What registration holds back until the code proves the address: the trial
 * and the marketing list. A spam signup that never verifies leaves no Stripe
 * customer and no subscriber, and nobody's inbox receives a welcome sequence
 * for an account they did not open.
 *
 * Only for a no-card signup, decided from the account as it stands. A paid
 * checkout linked its subscription at registration, so it is not `inactive`;
 * its trial is the one it bought, and paid accounts join the list through the
 * nightly sync, as they always have.
 */
async function activateVerifiedSignup(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      tier: true,
      createdAt: true,
      subscriptionStatus: true,
      acquisition: { select: { source: true } },
      _count: { select: { subscriptions: true } },
    },
  });
  if (!user || user.subscriptionStatus !== 'inactive' || user._count.subscriptions > 0) {
    return;
  }

  await startSignupTrial(userId);

  enqueueTrialSignupMailerLite({
    email: user.email,
    tier: user.tier,
    createdAt: user.createdAt,
    // Registration recorded where the signup came from, with a resolved lead
    // outranking the page's own claim. `direct_or_unknown` is not an origin,
    // so it joins the trial group alone, exactly as at registration.
    origin: normalizeSignupOrigin(user.acquisition?.source),
  });
}

const VERIFICATION_CODE_TTL_MS = 15 * 60 * 1000;
const VERIFICATION_CODE_ATTEMPTS = 5;

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/**
 * Replace the account's codes with a fresh one and mail it. Reports whether
 * the mail was accepted.
 *
 * Codes are unique across every account and drawn from 900,000 values, and an
 * account that never verifies keeps its code, so a new one can collide with a
 * live one. That is retried rather than surfaced: at registration a collision
 * would fail the request after the account exists, leaving an address that can
 * neither verify nor register again.
 */
async function issueVerificationCode(userId: string, email: string): Promise<boolean> {
  await prisma.emailVerificationCode.deleteMany({ where: { userId } });

  for (let attempt = 1; ; attempt++) {
    const code = generateRandomCode();
    try {
      await prisma.emailVerificationCode.create({
        data: { code, userId, expiresAt: new Date(Date.now() + VERIFICATION_CODE_TTL_MS) },
      });
    } catch (error) {
      if (isUniqueViolation(error) && attempt < VERIFICATION_CODE_ATTEMPTS) {
        continue;
      }
      throw error;
    }
    return sendEmailVerificationCode(email, code);
  }
}

// Verify token endpoint
router.get('/verify', async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'No token provided' });
    }

    const token = authHeader.substring(7);
    const payload = verifyToken(token);
    
    if (!payload) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    // Verify user still exists and is active
    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: {
        id: true,
        email: true,
        tier: true,
        isActive: true,
        timeZone: true,
        createdAt: true,
        emailVerificationPending: true
      }
    });

    if (!user || !user.isActive) {
      return res.status(401).json({ error: 'User not found or account deactivated' });
    }

    // Update lastLoginAt when token is verified (this tracks active usage)
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() }
    });

    res.json({
      valid: true,
      user: {
        id: user.id,
        email: user.email,
        tier: user.tier,
        timeZone: user.timeZone,
        createdAt: user.createdAt
      },
      // The browser leaves itself out of analytics when this is true; see
      // frontend/src/lib/internal-analytics.ts.
      operator: isAdminOperatorEmail(user.email),
      // The session is valid, but the product refuses it until the code is
      // entered; the workspace sends the visitor to /verify-email instead.
      emailVerificationPending: user.emailVerificationPending
    });
  } catch (error) {
    console.error('Token verification error:', error);
    res.status(500).json({ error: 'Token verification failed' });
  }
});

/*
 * Every no-card signup starts a Stripe trial, so an unmetered public endpoint
 * would let a script spend the Stripe API capacity checkout and billing need.
 * Set far above what a person signing up, and retrying a rejected password,
 * ever reaches.
 */
const registerRateLimit = createFixedWindowRateLimit({
  limit: positiveIntFromEnv('REGISTER_RATE_LIMIT', 20),
  windowMs: 10 * 60 * 1000,
  trustedHops: positiveIntFromEnv('TRUSTED_PROXY_HOPS', 1),
  message: 'Too many signup attempts. Please wait a few minutes and try again.',
});

// Register new user
router.post('/register', registerRateLimit, async (req: Request, res: Response) => {
  try {
    const {
      email,
      password,
      tier = 'premium',
      stripeSessionId,
      session_id,
      timeZone,
      // The lead token from a calculator results email, when the signup came
      // from one. Optional everywhere and never trusted on its own — see
      // `resolveCalculatorLead` for why the address has to match it.
      calculatorRef,
      /*
       * Which calculator the signup page was reached from, for the marketing
       * group below and nothing else. The page CTA carries no token — nothing
       * was emailed — so this is the only way that arrival can be attributed.
       * Unverified by nature and treated that way: it is run through an
       * allowlist, a resolved lead outranks it, and the worst a forged value
       * can do is put the registrant in one of our own groups.
       */
      signupOrigin,
      // `acceptsFirstDecisionHandoff`, which older signup pages still send,
      // is ignored: a client can no longer talk its way past the code.
    } = req.body;
    
    // Handle both parameter names for Stripe session ID
    const stripeSessionIdToUse = stripeSessionId || session_id;

    // Validate input
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    if (!validateEmail(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    const passwordValidation = validatePassword(password);
    if (!passwordValidation.isValid) {
      return res.status(400).json({ error: passwordValidation.error });
    }

    // As `PUT /profile` checks. An unknown tier has no Stripe price, so the
    // trial grant below would fail and leave the account open-ended.
    if (!['starter', 'standard', 'premium'].includes(tier)) {
      return res.status(400).json({ error: 'Invalid tier' });
    }

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({
      where: { email: email.toLowerCase() }
    });

    if (existingUser) {
      return res.status(409).json({ error: 'User with this email already exists' });
    }

    // Hash password
    const passwordHash = await hashPassword(password);

    /*
     * Resolved here, before the account exists, because the answer decides
     * two things: what the first decision is written from, and whether the
     * address is already proved or still has to be, by code.
     *
     * A lead token is forty-eight random characters. When the only place it
     * ever went is an email to the lead's own address, presenting one *and*
     * registering that address demonstrates control of the inbox — the same
     * thing the code demonstrates, established the same way, one round trip
     * earlier. The check is made on the server from the token alone, so a
     * client cannot declare itself verified by sending a flag.
     *
     * `tokenDisclosed` is the case where that argument does not hold. The
     * calculator page asks for the token back so it can take the visitor
     * straight to signup rather than making them wait on their inbox, and a
     * token handed to a page proves nothing about who owns the address —
     * anyone can type someone else's into the form. Such a lead still writes
     * the run as the first decision, because the figures are the figures, but
     * the account is not recorded as verified. The server decides this from
     * the row, never from anything the client sends.
     */
    const calculatorLead = await resolveCalculatorLead({
      token: calculatorRef,
      email: email.toLowerCase(),
    });
    const emailProvenByLink = calculatorLead !== null && !calculatorLead.lead.tokenDisclosed;
    /*
     * Every other signup proves its address by code before anything happens
     * to it — the trial page, a checkout, and a calculator run handed straight
     * from its results page alike. Until it does, the product refuses the
     * account (see `authenticate`), and the trial and the marketing list wait
     * for the code (see `activateVerifiedSignup`).
     *
     * The calculator handoff used to skip the code too, and so could anyone
     * who clicked "Skip for now": nothing checked `emailVerified`, so a script
     * could open accounts under any address, start a Stripe trial for each,
     * and put every one of those addresses on the marketing list. A results
     * page still hands its run straight to signup; the run is written as the
     * first decision now and opens once the code is entered.
     */
    const emailVerificationPending = !emailProvenByLink;

    // Create user
    const user = await prisma.user.create({
      data: {
        email: email.toLowerCase(),
        passwordHash,
        tier,
        timeZone: normalizeTimeZone(timeZone),
        emailVerified: emailProvenByLink,
        emailVerificationPending,
        subscriptionStatus: 'inactive'
      },
      select: {
        id: true,
        email: true,
        tier: true,
        timeZone: true,
        emailVerified: true,
        createdAt: true
      }
    });

    // If coming from Stripe checkout, link the paid subscription to this account.
    // Shared with the payment-success callback so a new signup and a returning
    // subscriber link a completed checkout through exactly the same path.
    if (stripeSessionIdToUse) {
      let linkedStripeSubscription = false;
      try {
        const linkResult = await stripeService.linkCheckoutSessionToUser({
          userId: user.id,
          email: user.email,
          checkoutSessionId: stripeSessionIdToUse,
          tier: tier as SubscriptionTier
        });
        linkedStripeSubscription = linkResult.linked;
      } catch (subscriptionError) {
        console.error('Error linking user to subscription:', subscriptionError);
        // Don't fail registration if subscription linking fails
      }

      if (!linkedStripeSubscription) {
        await prisma.user.update({
          where: { id: user.id },
          data: { subscriptionStatus: 'incomplete' }
        });
      }
    }

    // Create default privacy settings
    await prisma.privacySettings.create({
      data: {
        userId: user.id,
        allowDataStorage: true,
        allowAITraining: false,
        anonymizeData: true,
        dataRetentionDays: 30
      }
    });

    /*
     * Skipped only when an emailed link already proved the address. No row is
     * created then either: an unused code is one more live credential for an
     * account that will never be asked for it.
     *
     * A mail that fails to send does not fail the signup — the account
     * exists, and the verify page can ask for another code.
     */
    if (emailVerificationPending) {
      const sent = await issueVerificationCode(user.id, user.email);
      if (!sent) {
        console.warn(`Verification code not mailed at registration for user ${user.id}`);
      }
    }

    /*
     * The lead the server resolved outranks whatever the client said: it was
     * proved against this address a moment ago, while `signupOrigin` is just a
     * query parameter that survived a page load. They agree in the ordinary
     * case; when they do not, the verified one is the true story.
     */
    const signupEntryOrigin = calculatorLead
      ? (calculatorLead.kind === 'retirement'
        ? 'retirement_calculator' as const
        : 'coast_fire_calculator' as const)
      : normalizeSignupOrigin(signupOrigin);

    await recordSignupAcquisition({
      userId: user.id, email: user.email, lead: calculatorLead,
      signupOrigin: signupEntryOrigin ?? undefined, attribution: req.body.attribution,
    });

    // Generate token
    const token = generateToken({
      userId: user.id,
      email: user.email,
      tier: user.tier
    });

    // Only for an address already proved. Everyone else's trial starts when
    // the code is entered, so a signup that never verifies never reaches
    // Stripe. See `activateVerifiedSignup`.
    if (!stripeSessionIdToUse && !emailVerificationPending) {
      await startSignupTrial(user.id);
    }

    res.status(201).json({
      message: emailVerificationPending
        ? 'User registered successfully. Please check your email for verification code.'
        : 'User registered successfully. Your calculator result is waiting in your account.',
      user: {
        id: user.id,
        email: user.email,
        tier: user.tier,
        timeZone: user.timeZone,
        // Whether the address was proved, which an emailed calculator link
        // does. Reported, never accepted: the server decided.
        emailVerified: user.emailVerified,
        createdAt: user.createdAt
      },
      // Reported, never accepted. While true the product refuses this session
      // and the client sends it to /verify-email.
      emailVerificationPending,
      /*
       * The run is being written as this account's first decision, after this
       * response, and the account can open it now: the emailed link proved
       * the address. The client opens the workspace, which waits for that
       * write. A lead whose address still needs its code is seeded too, but
       * reports false here — by the time the code is entered the decision is
       * long written, and an older client reads true as "skip the code".
       */
      firstDecisionPending: calculatorLead !== null && !emailVerificationPending,
      token
    });

    // After the response, and unawaited. Someone who saved a calculator run
    // should find it waiting as their first decision, but a signup must never
    // wait on that write, and must never fail for it: the function returns a
    // reason rather than throwing, and the account is already created.
    void seedFirstDecisionFromLead({
      userId: user.id,
      lead: calculatorLead,
    }).then((outcome) => {
      if (outcome !== 'seeded' && outcome !== 'no-lead') {
        console.warn(`First decision not seeded for new account: ${outcome}`);
      }
    }).catch(error => {
      // It handles its own failures; this guards the unawaited promise so
      // nothing escapes as an unhandled rejection.
      console.warn('First-decision seeding rejected:', error);
    });

    /*
     * Put a no-card signup on the marketing list now rather than whenever the
     * nightly sync next runs — but only once the address is proved.
     *
     * `mailerlite-sync` walks the user table at 3am into its own group, so
     * these addresses were never lost; they were just up to a day late, which
     * is too late for anything that should greet a new account.
     *
     * This used to run for every registration, verified or not, as a
     * deliberate trade for speed. Spam signups reversed that: each one put an
     * address its owner never entered onto the trial group's welcome
     * sequence. Now an address waiting on its code joins when the code is
     * entered (`activateVerifiedSignup`), and the nightly sync skips it until
     * then. The verification mail says so.
     *
     * Paid checkouts are left to the nightly sync. The trial group exists to
     * convert someone who has not paid.
     *
     * After the response and unawaited, for the same reason as the seed above:
     * the account exists, and an email list must never be able to fail or
     * delay a registration.
     */
    if (!stripeSessionIdToUse && !emailVerificationPending) {
      enqueueTrialSignupMailerLite({
        email: user.email,
        tier: user.tier,
        createdAt: user.createdAt,
        origin: signupEntryOrigin,
      });
    }
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: 'Registration failed' });
  }
});

// Login user
router.post('/login', async (req: Request, res: Response) => {
  try {
    const { email, password, timeZone } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const validation = await validateUserCredentials(prisma, email, password);
    
    if (!validation.success) {
      return res.status(401).json({ error: validation.error });
    }

    const user = validation.user!;

    // Update last login
    const validTimeZone = isValidTimeZone(timeZone) ? timeZone.trim() : undefined;
    const effectiveTimeZone = validTimeZone || normalizeTimeZone(user.timeZone);
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date(), ...(validTimeZone ? { timeZone: validTimeZone } : {}) }
    });

    // Generate token
    const token = generateToken({
      userId: user.id,
      email: user.email,
      tier: user.tier
    });

    // Trigger non-blocking financial summary refresh if stale
    setImmediate(async () => {
      try {
        const { FinancialRevisionService } = await import('../services/financial-revision-service');
        await FinancialRevisionService.recomputeIfStale(
          user.id,
          24 * 60 * 60 * 1000,
          { categorize: false }
        );
      } catch (error) {
        console.error(`Failed to refresh summary on login for user ${user.id}:`, error);
        // Don't throw - this is a background operation
      }
    });

    res.json({
      message: 'Login successful',
      user: {
        id: user.id,
        email: user.email,
        tier: user.tier,
        timeZone: effectiveTimeZone,
        createdAt: user.createdAt
      },
      token,
      operator: isAdminOperatorEmail(user.email),
      // Signing in does not get an unverified signup past its code: the client
      // takes this session to /verify-email rather than the workspace.
      emailVerificationPending: user.emailVerificationPending === true
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Login failed' });
  }
});

/*
 * Attach a calculator run to the signed-in account.
 *
 * The other half of registration's seeding, for an address that already has an
 * account and so cannot register: the calculator sends that visitor to sign
 * in, and the sign-in page posts the lead token here once it has a session. A
 * visitor already signed in on the calculator page posts it directly. The run
 * becomes a new decision in the account, and `/app` opens on it.
 *
 * The lead must name this account's address — see
 * `attachCalculatorLeadToAccount` — so a token for anyone else attaches nothing.
 *
 * Open to an account still waiting on its code: sign-in attaches the run
 * before it knows where to go next, and the run waits behind the code like the
 * rest of the workspace.
 */
router.post('/calculator-lead', authenticateUserAllowUnverifiedEmail, async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  const outcome = await attachCalculatorLeadToAccount({
    userId: req.user.id,
    email: req.user.email,
    token: req.body?.calculatorRef,
  });
  if (outcome === 'failed') {
    return res.status(500).json({ error: 'Could not save that calculator run to your account.' });
  }

  res.setHeader('Cache-Control', 'no-store');
  return res.json({ attached: outcome === 'attached' || outcome === 'already-attached' });
});

// Get current user profile. Open before verification: the verify page reads
// the address the code went to, and whether there is still a code to enter.
router.get('/profile', authenticateUserAllowUnverifiedEmail, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: {
        id: true,
        email: true,
        tier: true,
        timeZone: true,
        isActive: true,
        emailVerified: true,
        emailVerificationPending: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true
      }
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({ user });
  } catch (error) {
    console.error('Profile fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch profile' });
  }
});

// Update user profile
router.put('/profile', authenticateUser, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { tier, timeZone } = req.body;
    const allowedTiers = ['starter', 'standard', 'premium'];

    if (tier && !allowedTiers.includes(tier)) {
      return res.status(400).json({ error: 'Invalid tier' });
    }
    if (timeZone !== undefined && !isValidTimeZone(timeZone)) {
      return res.status(400).json({ error: 'Invalid IANA time zone' });
    }

    const updateData: any = {};
    if (tier) updateData.tier = tier;
    if (timeZone) updateData.timeZone = timeZone.trim();

    const user = await prisma.user.update({
      where: { id: req.user!.id },
      data: updateData,
      select: {
        id: true,
        email: true,
        tier: true,
        timeZone: true,
        isActive: true,
        emailVerified: true,
        lastLoginAt: true,
        createdAt: true,
        updatedAt: true
      }
    });

    res.json({ 
      message: 'Profile updated successfully',
      user 
    });
  } catch (error) {
    console.error('Profile update error:', error);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// Change password
router.put('/change-password', authenticateUser, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    // Validate new password
    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      return res.status(400).json({ error: passwordValidation.error });
    }

    // Get current user with password hash
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { passwordHash: true }
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Verify current password
    const { comparePassword } = await import('./utils');
    const isValidCurrentPassword = await comparePassword(currentPassword, user.passwordHash);
    
    if (!isValidCurrentPassword) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    // Hash new password
    const newPasswordHash = await hashPassword(newPassword);

    // Update password
    await prisma.user.update({
      where: { id: req.user!.id },
      data: { passwordHash: newPasswordHash }
    });

    res.json({ message: 'Password changed successfully' });
  } catch (error) {
    console.error('Password change error:', error);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

// Logout (client-side token removal, but we can track it)
router.post('/logout', authenticateUserAllowUnverifiedEmail, async (req: AuthenticatedRequest, res: Response) => {
  try {
    // In a more sophisticated system, you might want to blacklist the token
    // For now, we'll just return success and let the client remove the token
    res.json({ message: 'Logged out successfully' });
  } catch (error) {
    console.error('Logout error:', error);
    res.status(500).json({ error: 'Logout failed' });
  }
});

// Forgot password - send reset email
router.post('/forgot-password', async (req: Request, res: Response) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    if (!validateEmail(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    // Find user by email
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase() }
    });

    if (!user) {
      // Don't reveal if user exists or not for security
      return res.json({ message: 'If an account with that email exists, a password reset link has been sent' });
    }

    if (!user.isActive) {
      return res.status(400).json({ error: 'Account is deactivated' });
    }

    // Generate reset token
    const resetToken = generateRandomToken();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    // Delete any existing reset tokens for this user
    await prisma.passwordResetToken.deleteMany({
      where: { userId: user.id }
    });

    // Create new reset token
    await prisma.passwordResetToken.create({
      data: {
        token: resetToken,
        userId: user.id,
        expiresAt
      }
    });

    // Send reset email
    const emailSent = await sendPasswordResetEmail(email, resetToken);

    if (!emailSent) {
      return res.status(500).json({ error: 'Failed to send password reset email' });
    }
    res.json({ message: 'If an account with that email exists, a password reset link has been sent' });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'Failed to process password reset request' });
  }
});

// Reset password with token
router.post('/reset-password', async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;

    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Token and new password are required' });
    }

    // Validate new password
    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      return res.status(400).json({ error: passwordValidation.error });
    }

    // Find reset token
    const resetToken = await prisma.passwordResetToken.findUnique({
      where: { token },
      include: { user: true }
    });

    if (!resetToken) {
      return res.status(400).json({ error: 'Invalid or expired reset token' });
    }

    if (resetToken.used) {
      return res.status(400).json({ error: 'Reset token has already been used' });
    }

    if (resetToken.expiresAt < new Date()) {
      return res.status(400).json({ error: 'Reset token has expired' });
    }

    // Hash new password
    const newPasswordHash = await hashPassword(newPassword);

    // Update user password
    await prisma.user.update({
      where: { id: resetToken.userId },
      data: { passwordHash: newPasswordHash }
    });

    // Mark token as used
    await prisma.passwordResetToken.update({
      where: { id: resetToken.id },
      data: { used: true }
    });

    res.json({ message: 'Password reset successfully' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

/*
 * Sending a code costs an email in an inbox the caller may not own, so a new
 * one waits a minute after the last. Both endpoints behave the same: they were
 * written as "send" and "resend", and the verify page offered both.
 */
const VERIFICATION_RESEND_COOLDOWN_MS = 60 * 1000;

async function sendFreshVerificationCode(
  req: AuthenticatedRequest,
  res: Response,
  sentMessage: string
) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { id: true, email: true, emailVerified: true }
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.emailVerified) {
      return res.status(400).json({ error: 'Email is already verified' });
    }

    const recentCode = await prisma.emailVerificationCode.findFirst({
      where: {
        userId: user.id,
        createdAt: { gte: new Date(Date.now() - VERIFICATION_RESEND_COOLDOWN_MS) }
      },
      select: { id: true }
    });

    if (recentCode) {
      return res.status(429).json({ error: 'Please wait before requesting another verification code' });
    }

    const emailSent = await issueVerificationCode(user.id, user.email);

    if (!emailSent) {
      return res.status(500).json({ error: 'Failed to send verification email' });
    }

    res.json({ message: sentMessage });
  } catch (error) {
    console.error('Send verification error:', error);
    res.status(500).json({ error: 'Failed to send verification code' });
  }
}

// Send email verification code
router.post('/send-verification', authenticateForEmailVerification, (req: AuthenticatedRequest, res: Response) =>
  sendFreshVerificationCode(req, res, 'Verification code sent to your email'));

// Resend verification code
router.post('/resend-verification', authenticateForEmailVerification, (req: AuthenticatedRequest, res: Response) =>
  sendFreshVerificationCode(req, res, 'Verification code resent to your email'));

/*
 * The code is now the only way into the workspace for a new signup, so
 * guessing it has to be slower than a code expires. Six digits leave 900,000
 * values and a code lives 15 minutes; ten tries per account in that time
 * makes a guess a one-in-ninety-thousand shot. Keyed by account rather than
 * address, because the caller is always signed in here.
 */
const verifyEmailRateLimit = createFixedWindowRateLimit({
  limit: positiveIntFromEnv('VERIFY_EMAIL_RATE_LIMIT', 10),
  windowMs: VERIFICATION_CODE_TTL_MS,
  keyBy: (req) => (req as AuthenticatedRequest).user?.id,
  trustedHops: positiveIntFromEnv('TRUSTED_PROXY_HOPS', 1),
  message: 'Too many attempts. Wait a few minutes, or ask for a new code.',
});

// Verify email with code
router.post('/verify-email', authenticateForEmailVerification, verifyEmailRateLimit, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';

    if (!code) {
      return res.status(400).json({ error: 'Verification code is required' });
    }

    const userId = req.user!.id;

    // Looked up within this account only, so a guess says nothing about
    // anyone else's codes.
    const verificationCode = await prisma.emailVerificationCode.findFirst({
      where: { code, userId }
    });

    if (!verificationCode) {
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    if (verificationCode.used) {
      return res.status(400).json({ error: 'Verification code has already been used' });
    }

    if (verificationCode.expiresAt < new Date()) {
      return res.status(400).json({ error: 'Verification code has expired' });
    }

    // Claimed before anything is granted, so two submits of one code cannot
    // both get through.
    const claimed = await prisma.emailVerificationCode.updateMany({
      where: { id: verificationCode.id, used: false },
      data: { used: true }
    });
    if (claimed.count === 0) {
      return res.status(400).json({ error: 'Verification code has already been used' });
    }

    const account = await prisma.user.findUnique({
      where: { id: userId },
      select: { emailVerificationPending: true }
    });

    /*
     * A signup waiting on this code is activated *before* the flag clears, so
     * `create-checkout-session` keeps refusing the account for as long as the
     * trial grant is still talking to Stripe. Clearing it first left a window
     * in which a Checkout minted in another tab saw neither a pending account
     * nor a trial, and finishing it would have billed beside the trial.
     *
     * The trial and list join run once per code, which the claim above makes
     * single-use. Two codes for one account can only both be live across a
     * resend, which waits a minute after the last code; and should two
     * activations ever overlap, the second grant finds the first's trial, a
     * trial with no card never bills, and the list join is idempotent.
     *
     * A failure in the activation must not fail the verification: the code is
     * spent and the address is proved, so a retry could only be refused. If
     * the process dies before the flag clears, the account stays pending and
     * simply asks for a new code, which activates it again.
     *
     * An account from before verification was required has nothing pending
     * and is simply marked verified.
     */
    if (account?.emailVerificationPending) {
      try {
        // Awaited before the 200 for the reason `startSignupTrial` gives.
        await activateVerifiedSignup(userId);
      } catch (error) {
        console.error(`Signup activation failed after verification for user ${userId}:`, error);
      }
    }

    await prisma.user.update({
      where: { id: userId },
      data: { emailVerified: true, emailVerificationPending: false }
    });

    res.json({ message: 'Email verified successfully' });
  } catch (error) {
    console.error('Verify email error:', error);
    res.status(500).json({ error: 'Failed to verify email' });
  }
});

/*
 * Every accepted message is an email to the founder, so a script must not be
 * able to fill the inbox. A person sends one, maybe two; the limit is set well
 * above that and well below what a flood needs.
 */
const contactRateLimit = createFixedWindowRateLimit({
  limit: positiveIntFromEnv('CONTACT_RATE_LIMIT', 5),
  windowMs: 60 * 60 * 1000,
  trustedHops: positiveIntFromEnv('TRUSTED_PROXY_HOPS', 1),
  message: 'Too many messages from this connection. Please try again later, or email hello@asklinc.com.',
});

// Contact form endpoint. See `screenContactSubmission` for what is refused and why.
router.post('/contact', contactRateLimit, async (req: Request, res: Response) => {
  try {
    const screening = screenContactSubmission(req.body);

    if (screening.outcome === 'reject') {
      return res.status(400).json({ error: screening.error });
    }

    if (screening.outcome === 'discard') {
      // Answered as a success so the sender has nothing to adapt to.
      console.info(`Contact form submission discarded (${screening.reason})`);
      return res.json({ message: 'Contact message sent successfully' });
    }

    const emailSent = await sendContactEmail(screening.submission);

    if (!emailSent) {
      return res.status(500).json({ error: 'Failed to send contact message' });
    }

    res.json({ message: 'Contact message sent successfully' });
  } catch (error) {
    console.error('Contact form error:', error);
    res.status(500).json({ error: 'Failed to process contact form' });
  }
});

export default router;
