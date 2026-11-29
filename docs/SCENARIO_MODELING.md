# Deterministic scenario modeling

Ask Linc can answer a supported what-if question with newly calculated, conditional results. A scenario result is not an observed financial fact and is not a forecast or guarantee. It is a deterministic model output produced from the user's canonical data plus a disclosed assumption ledger.

The registered calculators cover retirement withdrawal planning, target-home affordability, Coast FIRE, and a retirement plan from stated figures for accounts with no holdings linked. The scenario boundary lives under `src/scenarios/` so additional domains can add their own validated plans, packs, defaults, outputs, and execution without moving arithmetic into an LLM.

## Request flow

```mermaid
flowchart LR
    A["Active decision transcript"] --> B["Semantic context plan"]
    B --> C["Primary-model tool audit"]
    C --> D["Calculator registry"]
    D --> E["Required canonical data packs"]
    E --> F["Deterministic scenario runner"]
    F --> G["Scenario inputs and calculated facts"]
    G --> H["Answer generation"]
    H --> I["Deterministic grounding"]
    I --> J["Answer plus assumption disclosure"]
```

1. The OpenAI preflight planner identifies requested scenarios and returns a strict `scenarios` object keyed by registered calculator ID. It does not calculate results.
2. The configured primary Claude model audits the same keyed plans while making its required `request_data_packs` call. It can supply a plan the preflight omitted, but it does not receive data access or arithmetic authority.
3. The registry supplies required packs for every planned calculator and the pipeline widens context once for their combined dependencies.
4. Application code removes every traced retirement override from the inputs used to gather its baseline. Equality with a stated input does not exempt a field: "what if I retire at 58 instead" reaches the planner as both, and admitting it would rebuild the baseline on the hypothetical. The Social Security claiming age (the user's and their partner's) and the annual contribution are the exceptions, and they go the other way: each is withheld only when it equals a variant's, because a different stated value is the plan the what-if departs from. The plan as stated is kept alongside for step 5. Retirement analysis is deferred until both planning passes finish, then completed from the already-loaded snapshot when packs did not widen. A scenario discovered by either model cannot persist its hypothetical values as the baseline, and ordinary retirement requests no longer repeat a full context gather.
5. Whether the withheld values are needed after all is decided where the stored plan and the profile are in hand. If the baseline stops for want of planning inputs the requested variant is carrying, the pipeline completes it once more from the *stated* plan (before overrides were removed), folding in only fields that plan still lacks, and only when they close every gap. Starting from the stripped baseline would adopt a genuine what-if override as the comparison base. This is how a user stating a plan for the first time gets a projection instead of being asked for numbers they just gave while the scenario reports that it has no baseline. A user with a plan on file never reaches it: their stored inputs build the baseline and the variant is compared against it.
6. The registry executes each planned calculator by ID. The retirement runner inherits the completed baseline's portfolio and planning inputs. The home-affordability runner combines traced purchase inputs with connected cash and cash-flow aggregates plus the structured mortgage-rate observation. Each runner validates inputs and runs at most two variants.
7. Each calculator promotes its own validated inputs and outputs into `scenario_input` and `scenario_calculation` facts. It also owns compact evidence and deterministic assumption disclosure hooks.
8. The ordinary response validator verifies every displayed scenario value against those facts. Registry disclosures are appended even if the model omits them.

If a baseline or required holding data is unavailable, the runner returns a specific unavailable result. Ask Linc explains the missing prerequisite instead of inventing a number.

## Calculator registry

`src/scenarios/calculator-registry.ts` is the application-owned catalog. Every calculator definition declares:

- a stable ID and version;
- required semantic data packs;
- the exact overrides application code accepts, including type and bounds;
- named defaults and when they apply;
- the outputs the calculator can promote into evidence;
- its strict planner schema, semantic instructions, parser, executor, unavailable result, and compact evidence projection.
- its canonical-fact projection and deterministic assumption disclosure.

The registry builds the keyed preflight and primary-audit schemas, parses plans, combines their required packs, executes them, projects canonical facts, compacts Show the Math evidence, and produces assumption disclosures. A model can propose a registered plan, but it cannot add a calculator, pack, override, default, or output that application code did not register.

## Retirement withdrawal policies

The starting spending amount is expressed in today's dollars. Before withdrawals begin, every policy uses the historical sequence's CPI to translate that amount to its nominal value at withdrawal start. This holds initial purchasing power constant so the comparison isolates what happens after withdrawals begin.

| Policy | Behavior after withdrawals begin |
| --- | --- |
| `historical_cpi` | Adjusts monthly with the CPI path in each historical sequence. This is the existing baseline and represents constant real spending. |
| `flat_nominal` | Freezes the nominal withdrawal amount. Purchasing power generally falls over time when inflation is positive. |
| `fixed_growth` | Changes the nominal amount once per withdrawal anniversary by the requested annual rate. |

If a user requests a fixed annual bump but gives no rate, the runner uses 3% and marks it as a default. The answer explicitly discloses that assumption. Model-supplied rates outside the accepted semantic-plan range are discarded rather than silently driving a projection.

## Retirement v2 overrides

Every numeric override is accepted only when the semantic plan includes the user's short source wording. Untraceable model-supplied values are dropped before execution.

| Override | Behavior |
| --- | --- |
| Starting annual spending | Replaces the baseline retirement spending amount in today's dollars. |
| Annual pre-withdrawal contributions | Adds monthly contributions before withdrawals begin. The annual amount is in today's dollars and follows each historical sequence's CPI. |
| Retirement age | Changes retirement age and, unless separately supplied, withdrawal start age. |
| Withdrawal start age | Changes the accumulation/withdrawal boundary independently of retirement age. |
| Life expectancy | Changes the modeled withdrawal horizon. |
| Social Security claiming age | Moves the baseline's Social Security benefit from its own start age to this one by Social Security's claiming rules (`docs/RETIREMENT_INCOME.md`). Unavailable when the baseline counts no Social Security, when it is already being paid, or when the age is already past. |
| Partner's Social Security claiming age | At the partner's own age. Moves their benefit the same way, or with none of their own the start of a spousal benefit, and works the couple's spousal and survivor benefits out afresh (`docs/RETIREMENT_HOUSEHOLD.md`). Unavailable without a partner whose age is known, or when their claiming age would change nothing. |
| Withdrawal policy and fixed growth rate | Controls spending growth after withdrawals begin. |

Inputs not overridden remain inherited from the completed baseline:

- current age;
- current holdings and security mapping;
- the historical sequence methodology, return data, rebalancing, and end-of-period withdrawal timing.

A variant inherits the baseline's annual contribution: what the user stated, saved in Your numbers, or what their linked accounts receive in a typical month, and zero only when nothing says (`docs/RETIREMENT_CONTRIBUTIONS.md`). A variant that begins withdrawals now drops an inherited contribution rather than failing. Contributions are invested monthly at the portfolio's target allocation after that month's returns, stop before the first withdrawal, and are included in the real portfolio value measured at withdrawal start.

## Home affordability v1

The `home_affordability` calculator evaluates a specific target home against household cash flow. It is not a lender-underwriting or maximum-qualification calculator. Plaid Liabilities is not a prerequisite: connected total cash and transaction-based average income and expenses are used when they are linked, while the current housing cost being replaced is accepted only as a traced user input. Stated take-home pay, monthly spending and available cash outrank linked figures, and a cash total of zero with no cash account linked is unknown rather than a shortfall, so someone with nothing linked gets the whole assessment from what they state (see `docs/ANSWER_FIRST.md`).

Each variant can change:

- target home price and available purchase cash;
- down payment amount or percentage;
- mortgage rate and fully amortizing term;
- closing, moving, and immediate repair costs;
- property taxes, homeowners insurance, HOA dues, mortgage insurance, and maintenance;
- current housing cost, the emergency-fund target, and a take-home-funded monthly retirement contribution to preserve.

When the user omits them, the runner uses named defaults of 20% down, a 30-year loan, 3% closing costs, a 1% annual maintenance reserve, and a six-month emergency-fund target. A user-supplied mortgage rate takes precedence over the structured FRED 30-year fixed-rate observation. The runner never parses a rate out of model prose.

Property taxes and homeowners insurance have no universal safe default. They are excluded when absent, the monthly ownership result is marked as a lower bound, and downstream cash-flow or reserve facts carry the same caveat. Mortgage insurance is treated the same way when the down payment is below 20%. The runner returns an `incomplete` assessment instead of declaring the purchase affordable until those recurring costs, available cash, connected income and expenses, and the current housing cost being replaced are all available.

A stated current housing cost above the connected spending baseline means the two series disagree — housing paid from an unconnected account, or a categorization gap. Subtracting it would understate post-purchase spending, so the runner drops the spending baseline, records the shortfall in `missingInputs`, and still returns the upfront-cash and monthly-cost results instead of failing the whole calculation. A benchmark mortgage rate that arrives as zero or negative is treated as a provider fault rather than an interest-free loan; only an explicitly stated rate may be non-positive. An unusable comparison case is reported in `comparisonUnavailableReason` and never discards a valid primary case.

Outputs include mortgage principal, principal and interest, all-in monthly ownership cost, upfront cash needed, cash remaining, the change from current housing cost, post-purchase operating surplus, cash runway, and the emergency-fund gap. Existing payroll-deducted retirement contributions are already reflected in connected net deposits and are not subtracted again. When the user states a contribution funded from take-home cash, such as a checking-to-IRA transfer, the runner reports the surplus remaining after it and whether it still fits. Transfers and investment trades are excluded from the operating-expense baseline, so this explicit adjustment is subtracted exactly once and carries that funding caveat in canonical evidence.

A completed variant also names its binding constraint: the first failing constraint in the order upfront cash, monthly cash flow, a stated take-home-funded retirement contribution, emergency-fund floor, or `none` when all of them clear. Closing is impossible without the upfront cash, a negative operating surplus is structural, and the reserve floor is a cushion rather than a payment obligation. The binding constraint is withheld while the assessment is `incomplete`, because a missing input is not a shortfall. Two requested variants also receive deterministic monthly-cost and upfront-cash comparisons.

## Before anything is linked

Everyone the public calculators send to Ask Linc arrives with no accounts linked, and their first follow-up is about the run that opened their account. The holdings-based retirement projection has nothing to run for them, so those follow-ups used to end on "link an investment account" with no reason given. Two calculators answer them from the figures the user states instead, and linking becomes the upgrade rather than the price of an answer.

### Coast FIRE

The `coast_fire` calculator runs `services/coast-fire.ts`, the same formula the public page uses, on stated figures. Current age falls back to an age the user told Linc earlier and savings to the investment total from linked accounts and balances the user entered on the Finances page (the disclosure says which); the return (5%) and withdrawal rate (4%) fall back to the public calculator's defaults, and Social Security and a pension to none. Each income has its own start age, the years before a later one starts are a separate reserve in the target, and a fixed pension is counted at its worth in today's dollars (`docs/RETIREMENT_INCOME.md`). The age it plans through, which incomes are valued over and the market-history test runs to, is the one the user names (`lifeExpectancy`), then the one saved in Your numbers, then 95; a named age the retirement would already run past is reported rather than moved. Each fallback is named in the disclosure. Age and savings are never defaulted, and neither is spending when nothing linked says what the user spends: a request missing one asks for it ("no linked accounts needed") instead of running. A missing retirement age is the conventional 65 while it is still ahead of the user, and missing spending is their current spending when linked cash flow shows it; both are named in the disclosure. See `docs/ANSWER_FIRST.md`.

Given what the user invests each year, it also finds the first birthday at which savings could stop receiving new money and still reach the target. Contributions are added once a year, at the end of the year, and reaching the target only in the retirement year is not reported as coasting. A stated range ("$74,000 to $83,000") is planned as two variants, low and high. A comparison can also move when the user's partner claims Social Security (`partnerSocialSecurityStartAge`, `docs/RETIREMENT_HOUSEHOLD.md`).

Wherever a preset stands in for the user's holdings (see below), it also runs the savings through the public retirement calculator's engine on a disclosed preset mix (Balanced unless the user names Conservative or Growth): today's savings left alone until the retirement age, then spent through the planning age (95 unless named or saved), with Social Security and the pension each counted from its own start age, the user's cut in a bad market or a disclosed 20% comparison (`docs/RETIREMENT_FLEXIBILITY.md`), and income tax and health premiums (`docs/RETIREMENT_TAXES.md`), which the straight line does not count. The straight line says whether one average return clears the bar; the history says how often coasting from today actually would have. On the calculator lead in the screenshots that prompted this (38, $500,000, retiring at 55 on $80,000 a year), the money lasted in 10 of 517 historical sequences. The test runs once per distinct case, since contributions do not enter it, and it is skipped, never bent, when an input falls outside the engine's bounds (savings under $1,000). A failed test never costs the user the straight-line answer.

It requires the retirement pack. Coast FIRE itself needs nothing linked, but a user who has linked holdings then gets the holdings-based projection of leaving them alone until retirement in place of the preset test.

### Retirement plan from stated figures

The `stated_retirement_plan` calculator runs the public retirement calculator's engine (`services/retirement-quickplan.ts`): the user's stated plan against the full historical record, on a disclosed preset mix rather than their holdings. It never defaults the amount invested or the current age; it asks for them, and offers linking as the alternative. A missing retirement age is the conventional 65 (or now, for someone past it). A missing spending level is the user's current spending when their linked cash flow shows it; with nothing to read it from, the engine runs in its `rates` mode and the answer reports what the mix sustained in a bad and a typical stretch of history instead of a verdict. Every one of these is named in the disclosure. The mix defaults to the Balanced preset and the horizon to age 95. A pension runs beside Social Security, from the retirement age and as a fixed amount unless the user says otherwise (`docs/RETIREMENT_INCOME.md`). Every year's withdrawals and income are taxed, and health premiums are added from the first withdrawal, on how the user says their savings are held, their state's rate and their coverage, with all-pre-tax savings and a marketplace plan assumed, disclosed and asked about when unsaid (`docs/RETIREMENT_TAXES.md`). A change to an earlier plan ("what if I retire at 62 instead?", or "what if my partner claims at 70?") runs as a comparison against the plan as first stated. The engine's fixed levers (retire two or five years later, spend 10% less) are promoted as facts for the primary case.

It declares `appliesTo`: it runs only where the holdings-based projection cannot, and otherwise its plan is dropped before execution and the holdings-based projection answers. A dropped plan is not recorded as a request, so Answer Quality does not count it as a scenario that failed to run. It also declares `yieldsTo: ['coast_fire']`: Coast FIRE's market-history test runs the same engine on the same savings, so when both are planned for one answer the stated plan is dropped rather than showing two near-identical histories.

### Where a preset stands in

`src/scenarios/preset-stand-in.ts` is the one rule both calculators use. A preset mix stands in for the user's holdings in two cases: no holdings are linked, or holdings are linked and none of them maps to a return series the engine can simulate (`no_supported_simulation`, an all-crypto account, say). Disclosures name which case it was: "no investment holdings are linked" for the first, "none of your linked holdings map to a return series I can simulate" for the second, which also never offers linking to someone who already has.

### Asking for figures with a form

When Coast FIRE or the stated retirement plan stops for a figure nobody stated, its unavailable execution records the missing fields (`missingFields`) and everything it had already resolved (`knownInputs`: the user's words, an age they told Linc, a balance or spending figure from linked accounts or the Finances page, each with its origin). The calculator's `inputRequest` hook turns that into a form (`src/openai/input-request.ts`), and the registry puts the first one on the answer as `structuredResponse.input_request`. The prose ask in the disclosure stays, for any client that does not render the form.

The form lists what is missing first (marked as needed), then what Linc holds (filled in, saying where it came from), then the assumptions that have a default, each saying what a blank means. Its fields, bounds and options are the calculator's own, so the model never writes one. While the age itself is missing, Coast FIRE leaves the retirement age optional ("65 if you are under 65") and the form marks it needed as soon as the typed age reaches 65 (`requireWhen`), since 65 stands in only for someone under it. The stated plan's note gives its default as the rule it is, 65 or now for someone older, and names the concrete age when a known age is already past 65.

A partner whose age nobody gave is the one figure asked for after a run. Every retirement calculator runs the user's own plan without the partner, so the answer stands, and carries a form for the partner's age alone ("Include your partner"). The holdings-based projection, which is not a scenario calculator unless a what-if ran, gets the same form from the pipeline. A form that is still waiting on the user's own figures adds the partner's age as an optional field ("If left blank, I plan without your partner"). The field's bounds are the ones Your numbers keeps a partner's age in, and its sentence ("My partner is {value} years old.") is one the planner reads as the partner's age. See `docs/RETIREMENT_HOUSEHOLD.md`.

Submitting does not send numbers down a second path. Each filled field is written into its server-authored sentence ("I am {value} years old."), worded the way the planner is told to read that input, and the sentences plus the calculator's question ("What is my Coast FIRE number?") go as the user's next message in the same decision. The planner reads them, traces each to that wording, and every rule about stated figures applies unchanged, including the newest revision winning. A blank optional field is left out, so its default runs and is disclosed. The composer shows exactly what was sent.

A stored answer keeps its form: the response parser keeps none of the server's own fields, so the Ask route checks a saved `input_request` with `parseInputRequest` and puts it back, dropping it whole if any part does not hold together.

### Your numbers

Both calculators read the plan the user saved in Your numbers after anything stated in the decision and before linked data or defaults, name each saved figure and its date in the disclosure, and show it in the form as "From Your numbers". A completed run also hands the answer "Use these next time?" for the main case's stated figures that are not saved yet (`savableFigures`, `scenarioCalculatorRegistry.saveOffer`). See `docs/YOUR_NUMBERS.md`.

### What the answer says about linking

`collectMissingInputAsks` decides the note for a retirement question with no holdings linked, and it closes the answer, after every assumption disclosure:

- after a stated plan ran: what linking would change about it (the real mix and balances instead of the preset);
- after Coast FIRE ran: that linking runs the same market-history test on what the user holds instead of the preset (or, if the test was skipped, that linking adds one);
- while either calculator is asking for figures: nothing, since that ask already offers linking;
- otherwise: why the projection needs holdings, and that stated figures get a preset-mix run in the meantime.

The retirement scenario's "a completed retirement baseline is required" disclosure is suppressed whenever the baseline was blocked by something that note, or another missing-input ask, already explains.

## Evidence and persistence

Each scenario ID is a SHA-256 content fingerprint of its validated inputs, calculator version, and core outputs. Retirement IDs include the portfolio/security boundary, planning inputs, and withdrawal policy. Home-affordability IDs include the resolved purchase, mortgage, ownership-cost, cash, and cash-flow assumptions. The compact execution record includes:

- calculator and schema version;
- calculation time and status;
- the calculator-specific assumption ledger and origins;
- the calculator-specific metrics, comparisons, coverage limitations, and assessment state.

Records are persisted inside the conversation's Show the Math evidence manifest under `scenarioExecutions[calculatorId]`, and the Show the Math UI exposes both the keyed plan and calculation records. The Answer Quality admin report reads this keyed form plus the legacy singular retirement field, keeps its existing answer-level completion summary, and reports completed or unavailable calculations per calculator so a mixed run cannot hide a successful peer.

## Relevant files

| File | Responsibility |
| --- | --- |
| `src/scenarios/calculator-registry.ts` | Calculator manifest, lookup, parsing, execution, and evidence contracts |
| `src/scenarios/retirement-scenario.ts` | Plan schema, validation, execution, IDs, assumption ledger, canonical facts, disclosure, and compact evidence |
| `src/scenarios/home-affordability-scenario.ts` | Target-home inputs, mortgage and ownership-cost math, lower-bound coverage rules, cash-flow outputs, canonical facts, and disclosure |
| `src/scenarios/coast-fire-scenario.ts` | Coast FIRE from stated figures, the contribution path to coasting, canonical facts, and disclosure |
| `src/scenarios/stated-retirement-plan-scenario.ts` | The quick-plan engine on stated figures while no holdings are linked, canonical facts, and disclosure |
| `src/openai/input-request.ts` | The form a calculator hands the client for figures it is waiting on, and the check on a stored one |
| `frontend/src/components/InputRequestCard.tsx` | Renders that form under the answer and sends it as the next question |
| `src/openai/missing-inputs.ts` | The closing note when no holdings are linked, tailored to the calculator that answered |
| `src/retirement-analytics/engine/withdrawal-simulator.ts` | Withdrawal policy mechanics |
| `src/openai/context-planner.ts` | Semantic scenario identification in the preflight pass |
| `src/openai/claude-client.ts` | Scenario audit in the primary model's required tool call |
| `src/openai/analysis-pipeline.ts` | Pack widening, scenario execution, prompting, validation, and evidence |
| `src/openai/canonical-facts.ts` | Scenario-scoped facts and provenance |
| `src/openai/retirement-assumptions.ts` | Baseline retirement disclosure and legacy scenario-disclosure compatibility |
| `src/services/answer-quality.ts` | Scenario operational metrics |

## Next registered calculators

The registry boundary is designed for the following sequence, with each calculator added only when its deterministic engine and canonical outputs exist:

1. career-break and income-change cash flow;
2. debt payoff strategies;
3. portfolio allocation and downturn stress tests;
4. savings-goal timelines.
