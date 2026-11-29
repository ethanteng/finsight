/**
 * Optional Response Validator using Gemini
 *
 * Validates Ask Linc structured responses for:
 * - Calculation consistency
 * - Logical reasoning
 * - Unsupported assumptions
 */

import { GoogleGenerativeAI, GoogleGenerativeAIFetchError, type GenerationConfig } from '@google/generative-ai';
import * as Sentry from '@sentry/node';
import { AskLincResponse } from './structured-response';
import { FinancialContextSnapshot } from './types';
import { mergeAssetAllocation } from '../services/asset-class';
import { MAX_UNMODELED_REASON_FACTS } from './canonical-facts';
import {
  OMIT_SETTING,
  getActiveGenerationSetting,
  getActiveModel,
  getActiveNumericGenerationSetting,
} from './model-config';
import { cashFlowForecastFacts, withoutUnlinkedIncome } from './cash-flow-forecast-context';
import {
  balanceBasisNote,
  describeLinkedDataForModel,
  emptyPortfolio,
  incomeLinked,
  linkedOverview,
  netWorthIncludesHome,
  netWorthReviewerNote,
} from './linked-data';


const GOOGLE_AI_API_KEY = process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY || '';

export interface ValidationResult {
  valid: boolean;
  issues?: string[];
  /** Full prompt sent to Gemini (for Show the Math) */
  promptSent?: string;
  /** Raw text response from Gemini (for Show the Math) */
  rawResponse?: string;
}

let genAIClient: GoogleGenerativeAI | null = null;

function getClient(): GoogleGenerativeAI {
  if (!genAIClient) {
    if (!GOOGLE_AI_API_KEY) {
      throw new Error('GOOGLE_AI_API_KEY or GEMINI_API_KEY is required for response validation.');
    }
    genAIClient = new GoogleGenerativeAI(GOOGLE_AI_API_KEY);
  }
  return genAIClient;
}

const VALIDATION_PROMPT = `You are a financial response validator. Your job is to check if a financial analysis response is consistent and well-reasoned.

Given:
1. The user's question
2. The financial context that was available to the model (snapshot with portfolio, holdings, retirement data, etc.)
3. The financial analysis response (with summary, key_numbers, insights, suggested_actions)

Check for:
- Calculation consistency: Do the key_numbers align with the summary and insights?
- Logical reasoning: Are the conclusions supported by the data?
- Unsupported assumptions: Does the response invent data NOT present in the financial context? (If the snapshot contains portfolio value, holdings, withdrawal amounts, remembered personal context, etc., the response may use them—do NOT flag as invented. Age, household, occupation and retirement status supplied under "Remembered personal context" are user-stated facts the response is entitled to reason from, the counts under "Data quality" are the basis for any statement that connections are not reporting or that totals are incomplete, and the account names under "Accounts" and the amounts under "Projection coverage" / "Excluded from the projection" are the basis for naming which accounts a projection left out and how much it left out.)
- Formula errors: Are any financial formulas (e.g., 4% rule, debt-to-income) applied correctly?

Respond with a JSON object:
- If valid: { "valid": true }
- If invalid: { "valid": false, "issues": ["issue 1", "issue 2", ...] }

Be strict but fair. Only flag real problems.`;

/**
 * Format a rate stored as a decimal fraction for Gemini validation context.
 * Retirement metrics use 0.1538 = 15.38%, 0.08 = 8%. Values already above 1
 * remain fractions (e.g. 1.5 = 150% annual withdrawal / portfolio).
 */
export function formatMetricPercent(value: unknown, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  return `${(value * 100).toFixed(digits)}%`;
}

/**
 * Connection gaps, counted the way `collectMissingInputAsks` counts them, so
 * the reviewer sees the same number the user is shown. The advisory
 * annotations are excluded there because reconnecting cannot clear them, and a
 * reviewer told a different number would object to the answer's own wording.
 */
function countConnectionGaps(
  quality: NonNullable<NonNullable<FinancialContextSnapshot['financialSummary']>['quality']>
): number {
  return new Set(
    [...(quality.requiredUnavailableSourceIds ?? []), ...(quality.unavailableSourceIds ?? [])]
      .filter((id) => !id.endsWith(':holdings-coverage') && !id.endsWith(':balance-derived'))
  ).size;
}

/**
 * Bounded per line rather than by slicing the block: the reviewer needs to
 * recognize these details, not to store them, and `formatPersonalContextForModel`
 * writes occupation, employment status and retirement status last. A prefix cut
 * would drop exactly the fields the reported objection was about.
 */
const MAX_PERSONAL_CONTEXT_LINE_CHARS = 200;
const MAX_PERSONAL_CONTEXT_LINES = 20;

/** Enough to cover a real household's connections without unbounding the prompt. */
const MAX_ACCOUNTS_LISTED = 40;
/** Matches the fact pack's own cap, so every label here has a citable amount. */
const MAX_EXCLUSION_REASONS_LISTED = MAX_UNMODELED_REASON_FACTS;

function boundedPersonalContext(profile: string): string {
  return profile
    .split('\n')
    .slice(0, MAX_PERSONAL_CONTEXT_LINES)
    .map((line) => (line.length > MAX_PERSONAL_CONTEXT_LINE_CHARS
      ? `${line.slice(0, MAX_PERSONAL_CONTEXT_LINE_CHARS)}…`
      : line))
    .join('\n');
}

/**
 * Build a compact summary of the financial snapshot for validation.
 * Gives Gemini enough context to know what data was available to Claude.
 *
 * Exported for unit testing: what this omits, the reviewer treats as invented.
 */
export function buildSnapshotSummaryForValidation(snapshot: FinancialContextSnapshot): string {
  const parts: string[] = [];

  // The answer is told what is not linked and may say so; without the same
  // statement here the reviewer read "you have not linked a brokerage" as an
  // invented claim about the user.
  const linkedNote = describeLinkedDataForModel(snapshot.linkedData);
  if (linkedNote) parts.push(`Linked data: ${linkedNote}`);

  // The primary model is shown this block whenever the plan asks for it, so an
  // answer may legitimately say the user is retired or 77. Leaving it out here
  // made the reviewer object to demographics it simply could not see, which
  // costs a regeneration and puts a caveat on a sound answer.
  if (snapshot.userProfile) {
    parts.push(
      `Remembered personal context (user-stated biographical details, not financial balances):\n${boundedPersonalContext(snapshot.userProfile)}`
    );
  }

  // The plan the user saved is in the fact pack on every question; the
  // reviewer has to see it too, or a saved retirement age reads as invented.
  const saved = Object.entries(snapshot.statedFigures ?? {})
    .map(([key, figure]) => `${key}=${figure?.value}`);
  if (saved.length > 0) {
    parts.push(`Saved plan (Your numbers, the user's own figures): ${saved.join(', ')}`);
  }

  // Same omission, different field. The question context pack hands the primary
  // model `financialSummary.quality`, so an answer may legitimately say that
  // some connections are not reporting and that the totals are therefore
  // incomplete. Without the counts here the reviewer read a sourced caveat as
  // invented data.
  const quality = snapshot.financialSummary?.quality;
  if (quality) {
    // Only what is actually wrong, and each signal described as what it is.
    // `deriveSnapshotQuality` always returns this object with empty arrays, so
    // emitting it unconditionally announced "0 account connection(s) not
    // reporting" under an incomplete-totals heading on every healthy snapshot
    // -- a false premise that invites the reviewer to accept a caveat the
    // answer had no basis for. Staleness and source errors are not
    // incompleteness either: the totals carry those sources' last known
    // values, so only a missing connection gets that wording.
    const connectionGaps = countConnectionGaps(quality);
    const staleCount = quality.staleSourceIds?.length ?? 0;
    const errorCount = quality.errors?.length ?? 0;
    const qualityParts = [
      ...(connectionGaps > 0
        ? [`${connectionGaps} account connection(s) not reporting, so the totals above may be incomplete`]
        : []),
      ...(staleCount > 0 ? [`${staleCount} source(s) too old to count as current`] : []),
      ...(errorCount > 0 ? [`${errorCount} source(s) reported an error`] : []),
    ];
    if (qualityParts.length > 0) {
      parts.push(`Data quality: ${qualityParts.join('; ')}`);
    }
  }

  // The same totals the fact pack publishes: a zero from a kind nobody linked
  // is left out here too, or the reviewer would be told both that the user's
  // cash is not zero and that it is.
  const overview = snapshot.financialSummary?.financialOverview;
  if (overview) {
    const linked = snapshot.linkedData;
    const { shown, netWorthLeavesOut } = linkedOverview(linked, overview);
    const netWorthNote = netWorthReviewerNote(linked, netWorthLeavesOut, netWorthIncludesHome(overview));
    const totals = [
      linked?.accounts === 0 && !linked.entered?.accounts
        ? 'no linked accounts; balance totals are not available (not zero)'
        : null,
      shown.has('netWorth') ? `netWorth=${overview.netWorth}${netWorthNote ? ` (${netWorthNote})` : ''}` : null,
      shown.has('totalCash') ? `totalCash=${overview.totalCash}${balanceBasisNote(linked, 'cash')}` : null,
      shown.has('totalInvestments')
        ? `totalInvestments=${overview.totalInvestments}${balanceBasisNote(linked, 'investments')}`
        : null,
      shown.has('totalDebt') ? `totalDebt=${overview.totalDebt}${balanceBasisNote(linked, 'debt')}` : null,
      `homeValue=${overview.homeValue ?? 'null'}`,
    ].filter((item): item is string => item !== null);
    parts.push(`Financial overview: ${totals.join(', ')}`);
  }

  // The primary model is handed the account list only when the plan asks for
  // account details. Matching that gate keeps the reviewer from treating
  // accounts the model never saw as fair game. Exclusion reasons below still
  // carry the account labels a retirement answer quotes from `dataQuality`, so
  // those names remain visible when the projection left money out.
  if (snapshot.contextSelection?.accountsIncluded && snapshot.accounts?.length) {
    const accountNames = snapshot.accounts
      .slice(0, MAX_ACCOUNTS_LISTED)
      .map((account) => {
        const kind = [account.type, account.subtype].filter(Boolean).join('/');
        const institution = account.institution ? ` at ${account.institution}` : '';
        return `${account.name}${kind ? ` (${kind})` : ''}${institution}`;
      });
    const remainder = snapshot.accounts.length - accountNames.length;
    parts.push(
      `Accounts (names as the user labeled them${remainder > 0 ? `, ${remainder} more not listed` : ''}): ${accountNames.join('; ')}`
    );
  }

  const invPortfolio = snapshot.financialSummary?.investmentPortfolio;
  const invSnapshot = snapshot.investments;
  if (invPortfolio && !emptyPortfolio(snapshot.linkedData, invPortfolio.totalValue)) {
    parts.push(
      `Investment portfolio: totalValue=${invPortfolio.totalValue}${balanceBasisNote(snapshot.linkedData, 'investments')}, holdingsCount=${invPortfolio.holdingsCount}`
    );
    const allocation = mergeAssetAllocation(invPortfolio.assetAllocation);
    if (allocation.length) {
      parts.push(
        `Asset allocation: ${allocation.map((a) => `${a.type}=${a.value} (${a.percentage}%)`).join(', ')}`
      );
    }
  }
  if (invSnapshot?.holdings?.length) {
    const holdingNames = invSnapshot.holdings
      .slice(0, 50)
      .map((h: { security_name?: string; ticker_symbol?: string }) => h.security_name || h.ticker_symbol || 'unknown')
      .filter(Boolean);
    parts.push(`Holdings (sample): ${holdingNames.join(', ')}`);
  }

  const ra = snapshot.retirementAnalysis;
  // What the projection ran on and what it deliberately left out. These are the
  // figures an honest retirement answer opens with -- the modeled basis, the
  // excluded amount and share, and which accounts it came from -- and each one
  // is in the primary model's context pack under `dataQuality`. Omitting them
  // here made the reviewer object to a caveat the answer was required to state.
  const coverage = ra?.dataQuality;
  if (coverage && typeof coverage.unmodeledValue === 'number' && coverage.unmodeledValue > 0) {
    const excludedShare = typeof coverage.valueCoverage === 'number'
      ? ` (${((1 - coverage.valueCoverage) * 100).toFixed(1)}% of investments excluded, ${(coverage.valueCoverage * 100).toFixed(1)}% modeled)`
      : '';
    parts.push(
      `Projection coverage: modeledValue=${coverage.modeledValue ?? 'N/A'}, unmodeledValue=${coverage.unmodeledValue}${excludedShare}`
    );
    // Same ordering as buildCanonicalFactPack: largest first, so the cap keeps
    // the amounts an answer is most likely to quote (and that grounding can
    // cite), not whichever reasons happened to land first in the array.
    const reasons = [...(coverage.unmodeledReasons ?? [])]
      .filter((reason) => typeof reason?.amount === 'number' && Number.isFinite(reason.amount) && reason.amount > 0)
      .sort((left, right) => right.amount - left.amount)
      .slice(0, MAX_EXCLUSION_REASONS_LISTED);
    if (reasons.length) {
      parts.push(
        'Excluded from the projection, by account and cause: ' +
        reasons.map((reason) => `${reason.label}=${reason.amount} (${reason.kind})`).join('; ')
      );
    }
  }
  if (ra?._storedInputParams) {
    const p = ra._storedInputParams;
    parts.push(
      `Retirement params: currentAge=${p.currentAge}, retirementAge=${p.retirementAge}, annualWithdrawalAmount=${p.annualWithdrawalAmount}, withdrawalStartAge=${p.withdrawalStartAge}`
    );
  }
  if (ra?.stressTest) {
    const st = ra.stressTest;
    const survivalPct = formatMetricPercent(st.survivalRate, 1);
    parts.push(
      `Stress test (historical sequences): totalSequences=${st.totalSequences}, survivalRate=${survivalPct}`
    );
    if (st.depletionPercentiles) {
      const dp = st.depletionPercentiles;
      const pParts: string[] = [];
      if (dp.p10 != null) pParts.push(`p10=${dp.p10}y`);
      if (dp.p25 != null) pParts.push(`p25=${dp.p25}y`);
      if (dp.p50 != null) pParts.push(`p50=${dp.p50}y`);
      if (dp.p75 != null) pParts.push(`p75=${dp.p75}y`);
      if (dp.p90 != null) pParts.push(`p90=${dp.p90}y`);
      if (pParts.length) parts.push(`Depletion percentiles (years until depletion): ${pParts.join(', ')}`);
    }
    if (st.survivalRate >= 1) {
      parts.push(`Worst depletion sequences: N/A (all sequences survived)`);
    } else if (st.worstSequences?.byDepletion?.length) {
      const top = st.worstSequences.byDepletion.slice(0, 3).map((s) => `${s.sequenceId}:${s.yearsUntilDepletion}y`).join(', ');
      parts.push(`Worst depletion sequences (sample): ${top}`);
    }
  }
  if (ra?.metrics) {
    const m = ra.metrics;
    const num = (v: unknown, digits = 1) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : 'N/A');
    parts.push(
      `Retirement metrics: withdrawalRate=${formatMetricPercent(m.withdrawalRate)}, yearsOfExpenses=${num(m.yearsOfExpenses)}, equityAllocation=${typeof m.equityAllocation === 'number' && Number.isFinite(m.equityAllocation) ? m.equityAllocation.toFixed(1) + '%' : 'N/A'}`
    );
    if (m.historicalWithdrawalRates) {
      const hwr = m.historicalWithdrawalRates;
      parts.push(
        `Estimated withdrawal rates (heuristic percentiles): p10=${formatMetricPercent(hwr.p10)}, p25=${formatMetricPercent(hwr.p25)}, p50=${formatMetricPercent(hwr.p50)}, p75=${formatMetricPercent(hwr.p75)}, p90=${formatMetricPercent(hwr.p90)}`
      );
    }
  }

  // Long enough for both the observed average and the expected month, the
  // two figures an answer about monthly income or spending may quote.
  if (snapshot.incomeAnalysis) {
    parts.push(`Income analysis: ${snapshot.incomeAnalysis.slice(0, 400)}`);
  }
  if (snapshot.expenseAnalysis) {
    parts.push(`Expense analysis: ${snapshot.expenseAnalysis.slice(0, 400)}`);
  }
  if (snapshot.monthlyCashFlowAnalysis) {
    parts.push(`Monthly cash flow: ${snapshot.monthlyCashFlowAnalysis.slice(0, 1_000)}`);
  }

  // The forecast pack's figures are the ones an answer may quote, so the
  // reviewer sees the same facts, labelled as projections where they are.
  const forecast = snapshot.cashFlowForecast && snapshot.linkedData && !incomeLinked(snapshot.linkedData)
    ? withoutUnlinkedIncome(snapshot.cashFlowForecast)
    : snapshot.cashFlowForecast;
  if (forecast) {
    if (forecast.status === 'unavailable') {
      parts.push(`Cash flow forecast: unavailable (${forecast.reason ?? 'unknown reason'})`);
    }
    if (forecast.incomeNotLinked) {
      parts.push('Cash flow forecast: no checking or savings account is linked, so income and net cash flow are unknown and not projected');
    }
    // Every fact, uncapped. The pack already bounds each part where it is
    // built (recurring items, planned events, cards, cash accounts, one-offs),
    // the primary model sees all of them, and a figure dropped here is one the
    // reviewer would treat as invented.
    const lines = cashFlowForecastFacts(forecast)
      .map(fact => `- ${fact.label}: ${fact.value < 0 ? '-' : ''}$${Math.abs(fact.value).toFixed(2)}${fact.provenance.kind === 'forecast' ? ' (projection)' : ''}`);
    if (lines.length > 0) parts.push(`Cash flow forecast facts:\n${lines.join('\n')}`);
  }

  return parts.length > 0 ? parts.join('\n') : '(no snapshot data)';
}

/**
 * Model and level pairs this process has seen rejected, left out of later
 * reviews so a wrong pick costs one retry rather than one per answer.
 */
const rejectedThinkingLevels = new Set<string>();

/** Forget remembered rejections. Intended for tests. */
export function resetRejectedThinkingLevels(): void {
  rejectedThinkingLevels.clear();
}

function isThinkingRejection(error: unknown): boolean {
  return error instanceof GoogleGenerativeAIFetchError
    && error.status === 400
    && /thinking/i.test(error.message);
}

/**
 * The review's generationConfig, or none. Until these settings existed the
 * review ran on Gemini's own defaults with no generationConfig at all, so all
 * ship as `off` and nothing is sent unless an admin asks for it.
 *
 * The thinking level goes out as `thinkingConfig.thinkingLevel`, in the
 * lowercase Google's examples use. SDK 0.21 predates thinking and has no type
 * for it, but passes generationConfig to the API as given.
 */
function reviewGenerationConfig(model: string): {
  config: GenerationConfig;
  thinkingLevel: string | null;
} {
  const temperature = getActiveNumericGenerationSetting('validation', 'temperature');
  const maxOutputTokens = getActiveNumericGenerationSetting('validation', 'maxOutputTokens');
  const level = getActiveGenerationSetting('validation', 'thinkingLevel');
  const thinkingLevel = level === OMIT_SETTING || rejectedThinkingLevels.has(`${model}\u0000${level}`)
    ? null
    : level;
  return {
    config: {
      ...(temperature === null ? {} : { temperature }),
      ...(maxOutputTokens === null ? {} : { maxOutputTokens }),
      ...(thinkingLevel === null ? {} : { thinkingConfig: { thinkingLevel } }),
    } as GenerationConfig,
    thinkingLevel,
  };
}

/**
 * Run one review, keeping a rejected thinking level from failing it. A failed
 * review is reported as valid, so without the retry a level the model refuses
 * would switch the second review off without anyone seeing it.
 */
async function generateReview(client: GoogleGenerativeAI, prompt: string): Promise<string> {
  const modelId = getActiveModel('validation');
  const { config, thinkingLevel } = reviewGenerationConfig(modelId);
  const run = async (generationConfig: GenerationConfig) => {
    const model = client.getGenerativeModel({
      model: modelId,
      ...(Object.keys(generationConfig).length === 0 ? {} : { generationConfig }),
    });
    const result = await model.generateContent(prompt);
    return result.response.text().trim();
  };

  try {
    return await run(config);
  } catch (error) {
    if (thinkingLevel === null || !isThinkingRejection(error)) throw error;
    rejectedThinkingLevels.add(`${modelId}\u0000${thinkingLevel}`);
    const message = `Gemini ${modelId} rejected thinking level ${thinkingLevel}; reviewing without it. Pick another level in the admin AI settings.`;
    console.warn(message);
    Sentry.captureMessage(message, 'warning');
    const { thinkingConfig: _dropped, ...withoutThinking } = config as GenerationConfig & { thinkingConfig?: unknown };
    return run(withoutThinking);
  }
}

/**
 * Validate an Ask Linc response using Gemini.
 */
export async function validateWithGemini(
  response: AskLincResponse,
  context: { question: string; snapshot: FinancialContextSnapshot }
): Promise<ValidationResult> {
  if (!GOOGLE_AI_API_KEY && !process.env.GEMINI_API_KEY) {
    return { valid: true };
  }

  try {
    const client = getClient();
    const snapshotSummary = buildSnapshotSummaryForValidation(context.snapshot);
    console.log('Ask Linc: Gemini validation prompt includes snapshot summary, length:', snapshotSummary.length);

    const prompt = `${VALIDATION_PROMPT}

## User Question
${context.question}

## Financial Context (available to the model)
${snapshotSummary}

## Response to Validate
${JSON.stringify(response, null, 2)}

Respond with only the JSON object, no other text.`;

    const text = await generateReview(client, prompt);

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      return {
        valid: parsed.valid === true,
        issues: Array.isArray(parsed.issues) ? parsed.issues : undefined,
        promptSent: prompt,
        rawResponse: text
      };
    }

    return { valid: true, promptSent: prompt, rawResponse: text };
  } catch (err) {
    console.warn('Gemini validation failed:', err);
    return { valid: true };
  }
}
