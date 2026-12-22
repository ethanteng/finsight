# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

### Development
```bash
npm run dev              # Start both backend (port 3000) and frontend (port 3001)
npm run dev:backend      # Backend only
npm run dev:frontend     # Frontend only (next dev -p 3001)
npm run dev:sandbox      # Dev with Plaid sandbox data
npm run dev:production   # Dev with production data
```

### Build
```bash
npm run build            # Standard build
npm run build:backend    # Backend TypeScript + Prisma generation
npm run build:render     # Production build for Render deployment
```

### Test
```bash
npm test                         # All tests
npm run test:unit                # Unit tests only
npm run test:integration         # Integration tests
npm run test:security            # Security tests
npm run test:coverage            # Coverage report
npm run test:like-cicd           # Full CI/CD test suite
npm run test:enhanced-market-context  # Market context tests
npm run eval:llm                 # Deterministic Ask Linc quality evaluation
```

Run a single test file:
```bash
npx jest path/to/test.test.ts
npx jest --testNamePattern="test name"
```

### Lint & Type Check
```bash
npm run test:lint        # Check linting
npm run lint:fix         # Fix linting issues
npm run type-check       # TypeScript type check (no emit)
```

### Database
```bash
npx prisma migrate dev           # Run migrations in development
npx prisma generate              # Regenerate Prisma client
npx prisma studio                # Open Prisma Studio UI
```

## Architecture

**Ask Linc** is an AI-powered personal financial analysis platform. The backend is Express.js/TypeScript (port 3000) and the frontend is Next.js 15 with App Router (port 3001). PostgreSQL is the database, accessed via Prisma ORM.

### Backend (`/src/`)

The main entry point is `src/index.ts`; user-facing Ask routes are isolated in `src/routes/ask.ts`. Key subdirectories:

- **`auth/`** — JWT auth, middleware (`optionalAuth`, `requireAuth`, `adminAuth`), encrypted user service, Resend email, SnapTrade auth, manual accounts
- **`data/`** — Data orchestration (`orchestrator.ts`), caching, persistence, and external data providers: FRED economic indicators (`providers/fred.ts`), Brave Search API for RAG (`providers/search.ts`), Massive macro data (`providers/massive.ts`), and Tiingo Power quotes/news/adjusted prices (`providers/tiingo.ts`)
- **`openai/`** — Canonical AI pipeline: semantic context planning, primary-model data-pack tools, canonical facts, structured prompting, provider fallback, deterministic grounding, and lazy evidence
- **`services/`** — Business logic split into financial ingestion, calculations, snapshot/source persistence, profile/market services, billing, and integrations
- **`profile/`** — Bounded personal-context extraction, merging, home metadata, and encryption
- **`security/`** — AI rate limiting, prompt validation, output validation, security logging
- **`routes/`** — Ask, AI diagnostics, performance, and Stripe routes
- **`retirement-analytics/`** — Retirement planning calculations
- **`market-news/`** — Financial news aggregation

Key standalone files in `src/`:
- `plaid.ts` (139KB) — Plaid banking API integration (all Plaid routes)
- `snaptrade.ts` (25KB) — SnapTrade investment API

### Frontend (`/frontend/src/`)

Next.js App Router structure:
- **`app/`** — Pages and layouts. Protected area under `/app/*` (dashboard and finances). Marketing pages are at the root level (blog, features, FAQ, etc.)
- **`components/finances/`** — Financial overview, charts, analysis UI
- **`components/transactions/`** — Transaction display and filtering
- **`components/ui/`** — Reusable UI primitives (built on Radix UI + Tailwind)

### Data Flow

```
Plaid/SnapTrade → financial-ingestion.ts → financial-calculations.ts
                                      → financial-snapshot-persistence.ts
                                      → openai/context-planner.ts (semantic packs + search-query preflight)
                                      → openai/context-service.ts (local context; web search deferred)
                                      → Claude request_data_packs + query audit
                                      → validated Brave retrieval (only when selected)
                                      → deterministic scenario runner (when requested)
                                      → financial-reasoning-prompt.ts
                                      → Claude/OpenAI fallback
                                      → deterministic response validation → user
```

`contextPlanner` refers to the two-pass subsystem documented in `docs/CONTEXT_PLANNING.md`: the OpenAI `contextPlanner` model slot proposes the initial packs and standalone public search queries, and the configured Primary analysis model may widen the packs or refine the query plan through a constrained tool before retrieval and answer generation. Data-pack or search routing must not be rebuilt from question keywords or regular expressions, and the raw user prompt must not be used as a search-query fallback.

Supported what-if calculations run in application-owned scenario calculators after context planning. Models may identify a typed scenario request, but they do not compute outcomes. See `docs/SCENARIO_MODELING.md`.

Ask Linc answers first, for every user: it gives the most useful answer the linked data, the user's own stated figures (from any of their messages in the decision) and named, disclosed assumptions support, and closes on what one specific link would change about that answer. Not linked is never zero: `snapshot.linkedData` records what is linked by kind, a total or cash-flow figure for an unlinked kind is unknown rather than a fact, and no calculator reads it as a balance. A balance entered by hand on the Finances page is the user's own figure, not a linked account: it is counted under `linkedData.entered`, and every label, disclosure and closing note built on it says the user entered it. Where an input is missing and something real can stand in (the conventional retirement age, current spending from cash flow, the user's earlier figure), the application fills it and says so; the model still never estimates a number. The closing note is server-authored from the question's data needs and the planner's `personalDataQuestion` flag; the model does not write its own "link your accounts" line. See `docs/ANSWER_FIRST.md`.

A retirement question from an account with no holdings linked is still answered. Coast FIRE runs from the figures the user states, plus a market-history test of those savings on a disclosed preset mix, and a stated retirement plan runs the public retirement calculator's engine on a disclosed preset mix while the holdings-based projection cannot run (nothing linked, or nothing linked it can simulate), giving way to Coast FIRE when both are asked for. The answer closes on what linking would add to the answer just given, not on a refusal. This is what every calculator lead's first follow-up hits. When either calculator is missing a figure, the answer also carries a form for it (`structuredResponse.input_request`), built from the calculator's own fields and bounds, never by the model (a run that planned without a partner whose age nobody gave, in any retirement calculator, carries a form for that age alone); submitting it sends the figures as the user's next message in the decision, one server-written sentence per field, so the planner reads them like anything else the user types. See "Before anything is linked" in `docs/SCENARIO_MODELING.md`.

The public calculators compute every figure deterministically. Only `/retirement-calculator`'s published-rates mode, which has no personal run to save, still calls a model, and only to write the plain-language reading of that result. The reading's figures are checked against the engine's and a mismatch is logged, but the check does not gate: the page is free and unauthenticated, and a reading that states a number the engine did not produce is shown rather than withheld, because an empty panel was judged the worse outcome. The prompt is the only thing asking the model to stay inside the fact block. A reading is dropped only when the model returns nothing usable. It runs with no user, no snapshot and no conversation history. The grounding, the retry budget and the model call live in `src/services/calculator-interpretation.ts`. Everything a fact shows the model is a number the model may then write — labels and dates included — which is why published-rate labels carry no digits. See `docs/RETIREMENT_QUICKPLAN.md`.

Both calculators show a run's result on the page, free and without an address; what they lock is the plan beyond it. A run replaces the form with the result, and beside it the details Ask Linc plans with that the calculator never asked for (Your numbers' own fields, grouped as on that page: the retirement plan, a partner, taxes and health coverage) sit greyed out under one lock (`CalculatorLockedPlan`, `frontend/src/lib/calculator-locked-plan.ts`), with the email form in a bar above them rather than over them, so it never hides what it unlocks. The form unlocks them: it stores the lead, sends a "plan waiting" email that states no figures, and takes the visitor straight to signup with their address prefilled, where a password and the emailed verification code stand between them and the run as their account's first decision, with those same details as an all-optional `input_request` form under the answer (`src/services/calculator-plan-details.ts`). Each calculator locks only what its own form did not take, and Coast FIRE's one income figure is asked only for its timing, never beside a Social Security or pension amount that would count it twice. The signup page states no result. There is no run limit. A lead that does not store is a 503 and the visitor retries; nothing is emailed. An address that already has an account cannot register again: it gets the same figure-free email, linked through `/<calculator>/continue?to=sign-in` (the handover cookie is scoped to `/login` there), and the page sends it to `/login?source=<calculator>`; either way `POST /auth/calculator-lead` attaches the run to the account after sign-in and `/app` opens on it. No email states the answer. A visitor already signed in as that address is attached the same way and taken straight to `/app`. Attaching is idempotent per account and lead token — `Conversation.calculatorLeadToken` carries a unique index with `userId`, which seeding at registration also writes — and needs the lead's address to match the account's. A failed account lookup counts as a new address: signup's 409 recovers a real account to sign-in with the run. See "The plan opens in Ask Linc" in `docs/COAST_FIRE_EMAIL_CAPTURE.md`.

On registration the run is written as the account's first decision from the stored lead rather than a fresh run. The lead's address must match the registering one — a token is the only key to a lead, and a lead holds someone's retirement figures. Both calculators mint tokens from the same space, so `resolveCalculatorLead` tries each leads table in turn rather than asking the client which calculator it came from.

### Email verification

Every new signup proves its address before it can use Ask Linc: the trial page, the post-checkout signup, and a calculator run handed straight from its results page alike. Registration sets `User.emailVerificationPending` and mails a six-digit code; until the code is entered, `authenticate()` refuses the account with `403 EMAIL_NOT_VERIFIED` (only the verification endpoints, `GET /auth/profile`, logout, the calculator-lead attach and billing let it through; the code endpoints also admit a lapsed subscription, so a canceled paid signup can still verify and then renew), and `adminAuth` reads the account and refuses it too, so an unregistered operator address cannot be claimed. The no-card trial grant and the MailerLite join wait for the code: `POST /auth/verify-email` runs `activateVerifiedSignup` and only then clears the flag. A pending account cannot start a Checkout, which would bill beside the trial the code grants (the flag clearing last keeps that true while the grant runs), and the nightly sync skips it. The one skip is a calculator lead token that only ever left the system inside an email to its own address: following that link proves the inbox, so that signup is stored verified, nothing pending, and `/auth/register` reports `firstDecisionPending` so the client opens `/app` on the seeded run. A token handed back to the results page (`tokenDisclosedAt`) proves nothing, so that signup gets a code; its run is still seeded and opens once the code is in. `acceptsFirstDecisionHandoff`, which older pages send to ask for a skip, is ignored. `/app`, sign-in and the signed-in header send a pending session to `/verify-email?send=1`, which mails a fresh code once; the page offers no skip to it. Accounts created before the code was required never carry the flag and are not gated, verified or not; the verify page still offers them "Skip for now". The code endpoint allows ten tries per account per code lifetime, claims a code atomically, and resends wait a minute. This replaced an optional code ("Skip for now" from launch, and no code at all for results-page handoffs) that let spam signups run up Stripe trials and MailerLite welcome sequences. See `docs/EMAIL_VERIFICATION.md`.

### Your numbers

`/your-numbers` gathers the figures Ask Linc plans with when no linked account says them: age (remembered personal context), balances (manual accounts, counted as entered balances), monthly take-home and spending (the Finances overrides), and the retirement plan, the only new storage (`StatedFigures`, `src/services/stated-figures.ts`), taxes and health coverage included. Nothing is saved without the user's action, on the page or through "Use these next time?" under an answer (`src/openai/save-offer.ts`), because a decision holds what-ifs as well as the plan; the offer covers only the main case's stated figures, and the invested balance only when nothing investment-like is linked or entered. Calculators read saved figures after the current decision's and before linked data or defaults, and say so with the save date. See `docs/YOUR_NUMBERS.md`.

### Retirement income

Social Security and a pension are separate incomes in every retirement calculator, each with its own start age and inflation treatment (`RetirementAnalysisInput.incomeStreams`). They resolve the same way everywhere: the current decision, then Your numbers, then named defaults (Social Security from 67, a pension from the retirement age, as a fixed dollar amount). A fixed pension is the dollars it pays and never rises; the engine lets each sequence's inflation erode it. Coast FIRE adds a disclosed reserve for the years before a later income starts, and values a fixed pension under a disclosed 2.5% inflation assumption. The holdings-based projection counts both, and its what-ifs inherit them. A Social Security benefit belongs to an age: claimed at another, every calculator moves it by Social Security's own claiming rules (`src/services/social-security-claiming.ts`), so "what if I claim at 70?" runs the larger benefit rather than the same amount started later. See `docs/RETIREMENT_INCOME.md`.

A partner is planned for in every retirement calculator the same way (`src/services/household.ts`): their own Social Security (moved by the same claiming rules, on their own age) and pension, resolved from the decision, then Your numbers, then named defaults, and never without their age. Each partner plans through their own age, 95 unless stated; the plan runs until the later of the two, and at the first each one's own Social Security and pension stop with them. Spending stays the couple's unless the user says what one of them would spend alone. A married couple is also paid what Social Security pays only to the married: the lower earner's spousal benefit on the other's record, and from the first death the survivor benefit on the deceased's, each by Social Security's own reductions and limits. Marriage comes from the decision, then Your numbers, then the household status Linc remembers, and is never assumed: unknown, neither is counted and the answer asks. The planner extracts the partner once, in its retirement inputs, and `snapshot.statedPartner` carries it to every calculator. The one partner figure a calculator's own overrides carry is a what-if on when the partner claims (`partnerSocialSecurityStartAge`, at their age), which moves their benefit by the same claiming rules in every calculator. See `docs/RETIREMENT_HOUSEHOLD.md`.

Every retirement calculator that runs the historical engine also models spending flexibility, from one figure: how much of their spending the user could cut in a bad market (the decision, as a share, an amount or an essential floor, then Your numbers). Any withdrawal year that starts with the portfolio more than 20% below its inflation-adjusted value when withdrawals began is cut by that share, and spending is full again once it recovers. It is never assumed: unstated, the plan keeps fixed spending and a disclosed 20% cut runs beside it as a comparison, and the answer reports how often and how long the cut was in force as well as what it bought. Coast FIRE's market-history test runs it too; its straight-line number plans on full spending and says so. A stated cut too large to plan on (over 75%) is set aside, and the answer says it was. See `docs/RETIREMENT_FLEXIBILITY.md`.

Every retirement calculator that runs the historical engine also counts fund fees, income tax and health premiums, with the rules and figures in application code (`src/retirement-analytics/engine/taxes.ts`, `engine/healthcare.ts`, `engine/retirement-cash-plan.ts`) and every input disclosed. Fees are the holdings' known expense ratios, taken out of returns; the preset mixes have none. Each withdrawal year is planned at its start: taxable savings drawn first, then pre-tax, then Roth, with required minimum distributions and the 10% additional tax on pre-tax money drawn before 59½, on 2026 federal rules held level in today's dollars, the draw solved so spending is covered after tax and premiums (searching below the premium-credit cliff before past it). How the savings are held comes from linked accounts' own types, then the split the user states, then Your numbers, then all pre-tax (assumed, disclosed and asked, since it errs toward more tax); a married couple files jointly, an unmarried or unknown couple as two singles; state tax is the user's stated or saved rate, none in a state without income tax, otherwise not counted and asked. Health premiums are added on top of spending from the first withdrawal unless the user says spending already includes them: before 65 the coverage they name, the marketplace less the premium tax credit that year's income earns when they have not (assumed and asked; no credit below 100% or above 400% of the poverty line), from 65 Medicare Part B and D. A run that assumed any of it closes on what to tell Linc and carries an all-optional form; the sustainable withdrawal rates stay before tax and premiums and say so. The public calculator's own runs stay untaxed. See `docs/RETIREMENT_TAXES.md`.

The holdings-based projection also counts what goes in each year until withdrawals begin: the decision, then Your numbers, then what the linked investment accounts receive in a typical month (the median month's contributions less withdrawals over the last 12 complete months, times twelve, so a one-off transfer in is not assumed every year), then none, each disclosed. See `docs/RETIREMENT_CONTRIBUTIONS.md`.

### Remembered personal context

“What Linc remembers about you” is a bounded, field-level memory of user-stated biographical details such as age, location, household, and employment. It is encrypted at rest. Financial facts, goals, risk tolerance, and scenario assumptions belong to canonical data or active conversation context and must not be added to this memory. The extractor emits validated set/clear operations; it never appends free-form summaries.

### Cash flow (beta)

`/cash-flow` shows cash in (canonical income) and cash out (canonical spending) across cash accounts and credit cards, with a forecast from `src/cash-flow/`: recurring streams found in the user's history, a typical daily rate for everything else, and the user's planned events. Card purchases count when made; card payments and transfers are neither, so card payoff lives in the cash-position view (`src/cash-flow/position.ts`) and the card model (`src/cash-flow/cards.ts`), which projects each card's balance and interest at the usual pace and under the user's payoff plans. The cash position can be read for any set of cash accounts. Every flow lands in one account: a recurring stream in the one it was seen in (a payee seen in two accounts at once, like a split paycheck, is a stream in each), planned income and expenses in the one the user chose, a planned transfer between two of the user's cash accounts out of one and into the other, a card's payments in the account that has paid it, and anything without an account in the primary account where pay lands. So the accounts always add up to the whole. Where a card's interest is projected, its historical interest charges are taken out of what the savings forecast learns, so interest is counted once. The `cash_flow_forecast` data pack runs the same engine and publishes every figure an answer could quote as a fact — projections carry `forecast` provenance and a caveat — because the model may not add or net facts. Months before the connected history begins are unknown, not zero. The user can mark an upcoming item as already happened (`src/cash-flow/happened.ts`), such as a paycheck their balance already has while the bank shows it pending. A mark skips the item: the user is saying the live balance has it, so the cash position counts it on no day, its own or the first, in cash or on the card it pays; a card with a skipped payment is projected again so its later payments follow what it still owes. It changes when cash moves, never savings. See "Items that already happened" in the cash-flow doc. The user can move items in and out of what the forecast counts (`src/cash-flow/adjustments.ts`): a payee left out, a one-off counted, a stopped item kept, a transfer left out, a category left out, or a payee spread over months of its own (a yearly premium counts a twelfth a month for the year after it, however old the 90-day basis says it is). These change only what the forecast learns from, never the history; something that is not really income or spending is a category change instead, which corrects history everywhere. The page groups what is not on a schedule by category and lets the user change any listed transaction's category in place; applying one to a payee's other transactions also saves it as that payee's rule, and ingestion gives each new matching transaction its own override from the rule, so the user's own choice on any one transaction still wins. The month the forecast expects before planned events (`expectedMonthly`, exactly the override on an overridden side) is the app's expected monthly income and expenses: the Finances page shows it, and every Ask Linc question carries it as facts beside the observed averages, so forward-looking answers and the home-affordability calculator plan with it. The cash flow page splits that expected month's spending by category (`expectedSpendingByCategory`, the report's `usualSpending`), adding up to it; a spending override has no breakdown, since it says how much but not on what. Those averages count only months the history covers in full; the month the history starts partway through and the month in progress never enter one. See `docs/CASH_FLOW_FORECAST.md`.

### Account value history

An account's detail view on the Finances page charts its value over time (`src/services/account-value-history.ts`, `GET /api/finances/accounts/:id/history`). No provider gives a balance history, so each series has one source, named under the chart: a connected cash account or card is rebuilt from its posted transactions, working back from the reported balance in whole cents (provider amounts, pending left out, starting at the earliest posted transaction, refusing rather than guessing on another currency); every other account (investments, loans, entered balances) plots what Linc recorded. Every daily history row stores each account's Finances-page value with when its provider observed it (`FinancialSummaryHistory.accountValues`; the canonical observation, `snapshotTimestamp` then `lastSyncedAt`, except SnapTrade, where only the holdings sync counts), and a point is dated by that observation, so an account the provider has not refreshed adds no new day and an unconfirmed one adds none. A balance in another currency is neither recorded nor charted, as the canonical totals leave it out; the response marks it `unconverted`. An investment account's past is never estimated from today's holdings and old prices. See `docs/ACCOUNT_VALUE_HISTORY.md`.

### Read-only API

`/api/v1` (`src/routes/v1.ts`) lets another app read one account: `summary`, `history` and `transactions`, each built from the stored snapshot and daily history, so a request never calls a provider. It is reached only with an API key (`src/services/api-keys.ts`, `requireApiKey`), which is stored as a hash and opens no other route; a session token does not work there. Every route is a GET, and must stay one: a key is long-lived and held by someone else's app. The account behind a key passes the same checks as a session (`accountRefusal` in `src/auth/middleware.ts`). Response shapes are a contract with apps outside this repository: add fields, never rename or remove them. Transaction amounts have one sign convention, money in positive and money out negative on every account, which the stored `amount` does not. A total nothing reports to is null, not the zero the snapshot and history store, and each history point carries its coverage status and oldest source time. Any user can create, list and revoke their own under Account Settings on `/profile` (`src/auth/api-key-routes.ts`, session only, ten live keys at most); `npm run api-keys` does the same for an operator. `PublicApiCredential` and `/public-api` are the Public.com brokerage integration, not this. See `docs/READ_ONLY_API.md`.

### Marketing list membership

Three paths put an address in MailerLite, and they are not interchangeable.
`mailerlite-sync` re-posts the entire user table into `MAILER_LITE_GROUP_ID`
nightly. The two calculator `email-results` endpoints subscribe a visitor who
asked for results by email, into that calculator's group, with the run's
continue link as `coast_fire_continue_url` / `retirement_continue_url` so the
follow-up emails open the saved run and the signup keeps the lead's own
attribution. Those links carry `entry=drip_email`, which `/getstarted` reports
as its own entry rather than as a results-email open; they also carry the
token, so MailerLite access means access to those runs until they expire. A no-card
signup is subscribed into `MAILER_LITE_TRIAL_GROUP_ID` once its address is
proved — when its verification code is entered, or at registration when an
emailed calculator link proved it — plus the entry page's group when the signup
continued from one. A resolved lead token names the calculator, and a
click-through from the page declares it in `signupOrigin`, which the server
allowlists and a resolved lead outranks; registration records it as the
account's acquisition source, which is what verification reads back.
The cash-flow forecast page tags its buttons the same way
(`source=cash-flow-forecast`, origin `cash_flow_forecast`) and has no run to
hand over. It asks for no address before signup: a visitor not ready to connect
an account is offered TryCoast's cash flow check (`https://trycoast.me/#cash`,
a separate site, in a new tab) instead, so `MAILER_LITE_CASH_FLOW_GROUP_ID`
holds only signups that continued from the page. Paid checkouts are left to the
nightly sync. Every path runs after the response and cannot fail or delay the
request it follows.

Signup and calculator-lead attribution come from the visitor's landing, not the
page the form is on: `frontend/src/lib/landing-attribution.ts` remembers the
first campaign-tagged landing (or, failing one, the first outside referrer) in
localStorage for 90 days, so a visitor who clicks an ad, reads three pages and
signs up is still attributed to the ad, and a later click on one of our emails
does not replace it.

An operator's browser leaves itself out of analytics: signing in with an
`ADMIN_EMAILS` account (`/auth/login` and `/auth/verify` return `operator`), or
loading admin data, marks it in local storage, which GTM, Contentsquare, Vercel
Analytics and every dataLayer push check (`frontend/src/lib/internal-analytics.ts`).
It sends `internal_browser_marked` once first, so the admin Visitors tab can drop
that browser's earlier visits too. See `docs/admin/VISITOR_COHORTS.md`.

The list join waits for the verification code. It used to run at registration,
verified or not, as a deliberate trade for speed; spam signups reversed that,
because each one put an address its owner never entered onto the trial group's
welcome sequence. The nightly sync skips an account still waiting on its code,
and the verification mail's security note says the address is not added until
the code is entered.

### Tier System

Starter / Standard / Premium tiers control feature access. Tier checks are embedded throughout routes and services (not a centralized middleware). Stripe handles subscriptions.

An admin-created account — no Stripe subscription, `subscriptionStatus` `inactive` — reads as full access with no end to it. The admin panel can put an end date on one by converting it to a real Stripe trial (`/admin/user-trial`), because nothing here expires an account on a date: the only live gate blocks `canceled`, and Stripe is what produces that status when a trial with no payment method runs out. See `docs/admin/ADMIN_TRIALS.md`.

Registration writes that same shape, then, once the address is proved and when `STRIPE_SECRET_KEY` is set, runs the exact grant "Convert to trial" does with its 30-day default: before the 200 of `/auth/verify-email` for a signup that entered its code, or before the 201 for one an emailed calculator link proved. A signup that never verifies never reaches Stripe. A failure is caught and leaves the account indistinguishable from an admin-created one. `upgradeAction` in `getUserSubscriptionStatus` is the one place that decides what the signed-in header's "Upgrade your account" CTA does — neither header re-derives the rule from a status string, and both fail closed, including on a value the build does not recognise. It is not the inverse of `upgradeRequired`, which means access is already denied and paying is the way back in.

Two accounts have full access without paying for it, and they need different things:

- `checkout` — the no-card signup shape above. No Stripe customer, no subscription to duplicate, so Checkout is the whole story.
- `billing_portal` — a trial that collects no card, which is what `/admin/user-trial` grants. Its access genuinely stops at `trial_end`, so it needs the prompt most, but Checkout is the wrong answer: a second Checkout on the same customer mints a second subscription beside the first rather than converting it, and the card it saves also defeats the `missing_payment_method: cancel` that was meant to end the trial, so Stripe bills both. `create-checkout-session` refuses such an account outright (409 `ALREADY_SUBSCRIBED`). Adding a payment method to the subscription that already exists converts it in place, keeps the granted end date, and bills once.

Whether a trial has a card cannot be answered locally, and the Stripe metadata does not answer it either — `autoSyncSubscriptionTier` rewrites `source: 'admin_trial'` to `'web_checkout'` on the first webhook. So `subscriptionHasPaymentMethod` asks Stripe, for trialing subscriptions only, reading the same four fields Stripe resolves for `missing_payment_method`: the subscription's `default_payment_method`, then its legacy `default_source`, then the customer's `invoice_settings.default_payment_method`, then the customer's `default_source`. An unreachable Stripe means no CTA: prompting someone who already pays is worse than missing someone who does not. A trial that already has a card (or a legacy source Stripe will still charge) is converting on its own and is offered nothing, as is an account that is already paying. Operator emails in `ADMIN_EMAILS` are excluded from both paths; a comped account belonging to someone else cannot be, because nothing in the database marks it.

Both destinations are forwarding pages opened in a new tab — `/subscribe` for checkout, `/billing` for the portal. Neither kind of Stripe session has a durable URL, and minting one before opening a tab is what popup blockers stop, so a plain link to a page that mints on mount is the only form that is both reliable and works from the session: `/subscribe` sends the stored token so the server fills `customerEmail` itself, and `/billing` sends it so the server resolves the Stripe customer itself. Neither trusts anything the client says about identity, and both refuse to forward to a host that is not the Stripe one they expect.

### Multi-AI Support

The platform supports OpenAI (GPT-4), Anthropic (Claude), and Google (Gemini) with intelligent model selection. The `openai/` directory name is historical — it handles all AI providers.

### External Integrations

| Service | Purpose |
|---|---|
| Plaid | Bank account/transaction data |
| SnapTrade | Investment portfolio data |
| FRED | Economic indicators and published rate benchmarks |
| Massive (formerly Polygon.io) | Delayed SPY daily movement, Treasury yield curve, and inflation expectations |
| Financial Modeling Prep Starter | Fund metadata and normalized expense, country, and sector exposure data |
| Tiingo Power | Adjusted price history, batched IEX quotes, and market news |
| RentCast | Home valuation |
| Brave Search | RAG for real-time financial info |
| Stripe | Subscription billing |
| MailerLite | Email marketing (subscribe on no-card signup; daily sync at 3 AM EST) |
| Resend | Transactional email |
| Sentry | Error tracking (frontend + backend) |

### Deployment

- **Frontend**: Vercel
- **Backend**: Render (use `build:render` script)
- **Database**: PostgreSQL on Render
- **CI/CD**: GitHub Actions (`.github/workflows/ci-cd.yml`)
