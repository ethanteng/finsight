# Email verification at signup

Every new account proves its address before it can use Ask Linc. This covers
the trial page (`/getstarted`), the post-checkout signup (`/register`), and a
calculator run handed straight from its results page. The proof is the
six-digit code mailed at registration. A signup that followed one of our
calculator emails here has already proved the address by following the link,
so it is the only one that skips the code.

## Why

The code step used to be optional. `/verify-email` offered "Skip for now" from
the day it shipped (August 2025), and from October 2026 a calculator run handed
over by its results page skipped the code entirely. Nothing on the server
checked `emailVerified`, so a script could post to `/auth/register` under any
address. Each such signup:

- started a 30-day Stripe trial;
- joined the MailerLite trial group, whose welcome sequence then went to an
  inbox that never signed up;
- added a user row.

Making the code required on the server, and holding those side effects back
until the code is entered, means a signup that never verifies leaves no Stripe
customer, no subscriber and no access. A bot can still create the row, and the
code mail still goes out. Only a challenge on the signup form (such as
Cloudflare Turnstile) stops that.

## The rule

`User.emailVerificationPending` is set at registration for every account whose
address is not yet proved, and cleared by the code that proves it.

- **The API refuses a pending account.** `authenticate()` in
  `src/auth/middleware.ts` answers `403 { code: "EMAIL_NOT_VERIFIED" }`. It is a
  403 rather than a 401 because the session is valid, and the pages that send a
  401 to sign-in would loop forever. These routes are the exceptions, through
  `authenticateUserAllowUnverifiedEmail`:
  - `GET /auth/profile`;
  - `POST /auth/send-verification`, `/auth/resend-verification` and
    `/auth/verify-email`;
  - `POST /auth/logout`;
  - `POST /auth/calculator-lead`.

  The billing routes (`requireAuthAllowLapsedSubscription`) stay open too, and
  the three code endpoints (`authenticateForEmailVerification`) also let a
  lapsed subscription through. Otherwise a paid signup that never entered its
  code and was then canceled would be refused the code for being lapsed and
  refused a renewal for being unverified. Sign-in sends such an account to the
  code page before it looks at the subscription.

  Routes that rely only on the global `optionalAuth` are not gated, the same as
  the lapsed-subscription gate. The admin routes are the exception: `adminAuth`
  reads the account behind the session's address and refuses it while
  pending. Without that, anyone could register an operator address that had
  no account yet and use the admin pages at once.
- **Registration holds back the trial and the list join.** For a pending
  account `/auth/register` mails the code and does nothing else external. When
  the code is entered, `POST /auth/verify-email` claims the code (single use),
  runs `activateVerifiedSignup`, and only then clears the flag and sets
  `emailVerified`. For a no-card account (`inactive`, no subscriptions), that
  function:
  - runs the 30-day trial grant, awaited before the 200 for the reason
    `startSignupTrial` gives;
  - adds the address to the MailerLite trial group, plus the group of the page
    the signup came from, read back from `UserAcquisition.source`.

  A paid checkout linked its subscription at registration, so neither happens
  for it. The nightly `mailerlite-sync` skips pending accounts.

  The flag clears last so that checkout keeps refusing the account until the
  trial exists. If the process dies in between, the account stays pending and
  asks for a new code, which activates it again; a second grant finds the
  first trial, and a trial with no card never bills.
- **No Checkout while pending.** `create-checkout-session` refuses a pending
  account with `EMAIL_NOT_VERIFIED`, which `/subscribe` turns into a redirect
  to the code page. Otherwise a Checkout minted before the code, or while the
  code's trial grant is still running, and finished after it would sit beside
  the trial, and the account would be billed twice.
- **The emailed calculator link is still proof.** A lead token that only ever
  left the system inside a message to its own address registers the account
  with `emailVerified: true` and nothing pending. The trial and the list join
  then happen at registration, as before, and `/app` opens on the first
  decision. A token handed back to the results page (`tokenDisclosedAt`)
  proves nothing about the inbox, so that signup gets a code. Its run is still
  written as the first decision and opens once the code is in.
  `acceptsFirstDecisionHandoff`, which older signup pages send, is ignored.

## Accounts from before the rule

The column defaults to `false`, so no existing account is gated, whether or not
it ever verified. It is never moved into the pending state, and the nightly
sync treats it as before. On `/verify-email` such an account still sees "Skip
for now", and entering a code simply records `emailVerified`.

## The client

- `RegisterForm` opens `/app` only when the response says `emailVerified`.
  Every other signup goes to `/verify-email`.
- `/verify-email`:
  - names the address the code went to;
  - has one "Send a new code" button and a "Wrong address? Sign out" link;
  - with `?send=1`, asks once for a fresh code and drops the flag from the URL;
  - offers no skip to a pending account.
- `/app` (through `/auth/verify`), sign-in (through `/auth/login`) and the
  shared signed-in header (through `GET /auth/profile`) read
  `emailVerificationPending` and send a pending session to
  `/verify-email?send=1`. That is usually a returning visitor whose
  registration code has expired.

## Guessing and collisions

The code is now what stands between a signup and the workspace.

- **Rate limit.** `/auth/verify-email` allows ten tries per account per 15
  minutes, the life of a code (`VERIFY_EMAIL_RATE_LIMIT`). It looks a code up
  only within the signed-in account.
- **One use.** A code is claimed atomically before anything is granted.
- **Resends.** Sending a code waits a minute after the last one, on both send
  endpoints.
- **Collisions.** Codes are unique across all accounts, and accounts that never
  verify keep theirs. `issueVerificationCode` therefore draws again on a
  collision instead of failing a registration whose account already exists.
