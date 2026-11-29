# Retirement results email

`/retirement-calculator` shows its model's answer on the page and locks the
plan beyond it. This is the step that unlocks it: an email address, a
password, and the run waiting as their first decision, with the details the
page locked as a form under the answer.

It mirrors the Coast FIRE flow documented in `COAST_FIRE_EMAIL_CAPTURE.md` and
shares its machinery. This page covers what differs.

## The flow

1. A visitor runs the model. A plan result is shown, with the locked plan and
   the capture beside it (`COAST_FIRE_EMAIL_CAPTURE.md`, **The plan opens in
   Ask Linc**).
2. `POST /api/retirement-quickplan/email-results` re-runs the model from the
   submitted figures and stores a `RetirementLead` row with a random token. If
   the lead does not store, it answers 503, sends nothing, and the page asks
   the visitor to try again.
3. For a new address it sends the figure-free "plan waiting" email through
   Resend as HTML and plain text, and the page takes the returned token
   straight to `/getstarted?source=retirement-calculator&entry=results_page`,
   where the visitor chooses a password and then enters the verification code
   registration mails, which opens `/app` on the seeded first decision (see
   `EMAIL_VERIFICATION.md`). An address that already has an account
   gets the same figure-free email worded for sign-in, linked to
   `/retirement/continue?ref=<token>&to=sign-in`, and the page sends it to
   `/login?source=retirement-calculator`. Either way, sign-in attaches the run
   through `POST /auth/calculator-lead` and opens `/app`. A visitor
   already signed in as that address skips both: the run is attached and the
   page opens `/app` directly.
4. After the response, the address is added to MailerLite, in the retirement
   group, with `retirement_continue_url` for the follow-up emails' buttons.
   See step 5 of `COAST_FIRE_EMAIL_CAPTURE.md`: same link plus
   `entry=drip_email`, reported as its own signup entry, and readable by
   anyone with access to the MailerLite account until the token expires.
5. The email's call to action links to `/retirement/continue?ref=<token>`,
   which moves the token into a short-lived first-party cookie and redirects to
   a clean `/getstarted?source=retirement-calculator`.
6. `/getstarted` spends the cookie, exchanges it through
   `GET /api/retirement-quickplan/signup-context/:token`, and shows what the
   visitor entered with the address prefilled. It states no verdict.

## What differs from Coast FIRE

**The model already runs on the server.** Coast FIRE recomputes a formula; this
re-runs the simulation. That is not as expensive as it sounds: a plan the
visitor ran moments ago is still in the quick plan's in-process cache, so the
usual path costs nothing. The principle is the same either way — an emailed
figure carries our branding, so it has to be one we computed, never one read
out of a request body.

**A run without a verdict is refused.** In `rates` mode the model has no
portfolio or spending level and will not invent one, so there is no survival
figure to send. The endpoint returns 400 naming the box that would produce one,
and the capture form does not render at all.

**The stored outcome is the one the account shows.** The model is
deterministic given its inputs, but both the engine and the checked-in market
dataset change, so the first decision is written from the survival rate on the
row rather than a fresh run. It is shown to one decimal, because rounding a
99.6% survival rate to "100%" overstates it.

## Shared machinery

| Piece | Where |
|---|---|
| Token shape, lifetime, and minting | `src/services/lead-token.ts` |
| Handover cookie read/clear, token pattern | `frontend/src/lib/calculator-handover.ts` |
| The `/continue` redirect | `frontend/src/lib/calculator-handover-redirect.ts` |
| Per-caller fixed window | `src/routes/fixed-window-rate-limit.ts` |
| One address into a MailerLite group | `src/services/mailerlite-subscribe.ts` |

The two calculators keep separate cookies (`asklinc_rt_ref` and
`asklinc_cf_ref`), separate tables, separate MailerLite groups, and separate
rate-limit windows, so neither can answer for the other.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `MAILER_LITE_RETIREMENT_GROUP_ID` | — | The retirement group. Unset means the address reaches the subscriber list without a group. |
| `RETIREMENT_EMAIL_RATE_LIMIT` | 5 | Sends per caller per minute. Far below the model's own 20: every accepted request puts mail in an address the caller chose. |
| `RETIREMENT_CONTEXT_RATE_LIMIT` | 30 | Token lookups per caller per minute, on its own window so a send does not spend it. |
| `RETIREMENT_QUICKPLAN_TRUSTED_PROXIES` | 1 | Shared with the model endpoint. See `routes/fixed-window-rate-limit.ts`. |

A migration adds `retirement_leads`; apply it before or with the backend.

## Analytics

`retirement_results_emailed` is pushed on a successful send, carrying
`survival_band` (strong, mixed, or weak), `source_page`, and `content_type` —
never the address, and never the exact rate, which is close enough to a
fingerprint of one person's plan to be worth not sending. GTM needs a Custom
Event trigger and a GA4 Event tag for it, and it should be a key event in GA4
Admin.

After the email CTA restores the stored plan, the browser pushes
`calculator_results_email_cta_opened` with `calculator_type=retirement`,
`signup_origin=retirement_calculator`, and `signup_entry=results_email`. Those
fixed, non-sensitive attribution fields stay on the later trial events. The
backend records the first successful token exchange in `continuedAt`, which is
reported live in `/admin/retirement-calculator` and `/admin/marketing` without
waiting for the GA4 daily export.
