/**
 * Claude Client for Ask Linc Financial Reasoning
 *
 * Uses Anthropic Claude Sonnet as the primary LLM for financial analysis.
 */

import Anthropic from '@anthropic-ai/sdk';
import * as Sentry from '@sentry/node';
import { buildFinancialReasoningPrompt, FinancialReasoningPromptInput } from './financial-reasoning-prompt';
import {
  getActiveGenerationSetting,
  getActiveModel,
  getActiveNumericGenerationSetting,
  type ModelSlotId,
} from './model-config';
import {
  CONTEXT_PACK_IDS,
  contextPackCatalogForPrompt,
  isContextPackId,
  type ContextPackId,
} from './context-packs';
import {
  scenarioCalculatorRegistry,
  type ScenarioPlanRecord,
} from '../scenarios/calculator-registry';
import type { PlannedSearchQuery } from '../data/search-types';
import { UNTRUSTED_CONTENT_RULE } from '../security/prompt-hardening';
import {
  SEARCH_QUERY_JSON_SCHEMA,
  parsePlannedSearchQueries,
  validateSearchPlan,
} from './search-query-plan';

let anthropicClient: Anthropic | null = null;

function getClient(): Anthropic {
  if (!anthropicClient) {
    const apiKey = process.env.ANTHROPIC_API_KEY || '';
    if (!apiKey) {
      throw new Error('ANTHROPIC_API_KEY is required for Ask Linc pipeline. Set it in your environment.');
    }
    anthropicClient = new Anthropic({ apiKey });
  }
  return anthropicClient;
}

export interface AskClaudeOptions {
  model?: string;
  maxTokens?: number;
  /**
   * Which configured slot supplies the model and its generation settings.
   * Defaults to the primary analysis slot, which is what every caller that
   * predates the second Anthropic slot means.
   */
  slot?: AnthropicSlotId;
  /**
   * How long to wait on a single request before giving up, in milliseconds.
   *
   * Omitted, the SDK's own default applies — ten minutes. That is the right
   * default for an authenticated answer someone is waiting on and the wrong
   * one for an optional panel on a public page, where a stalled provider
   * should drop the panel rather than hold the request open.
   */
  timeoutMs?: number;
  /**
   * Retries for this request. The SDK retries a *timeout* by default, so a
   * caller bounding its total wait has to set this as well as `timeoutMs` —
   * otherwise the ceiling it thinks it set is multiplied by the retry count.
   */
  maxRetries?: number;
  /**
   * Receives the response's `stop_reason`. A reply that ends early reads like
   * one that finished, and only the stop reason says which; the text alone
   * cannot.
   */
  onStopReason?: (stopReason: string | null) => void;
}

/** The slots this client serves. Both are configured as Anthropic models. */
export type AnthropicSlotId = Extract<ModelSlotId, 'analysis' | 'calculatorNarrative'>;

export const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;

export interface DataPackToolAuditResult {
  packs: ContextPackId[];
  searchQueries: PlannedSearchQuery[];
  scenarioPlans: ScenarioPlanRecord;
  reason: string;
  model: string;
  durationMs: number;
}

/**
 * Anthropic requires `max_tokens`, so this slot's setting is not omittable and
 * an unusable stored value still has to resolve to a number.
 */
export function resolveAskLincMaxOutputTokens(): number {
  const value = getActiveNumericGenerationSetting('analysis', 'maxOutputTokens');
  return value !== null && value > 0 ? value : DEFAULT_MAX_OUTPUT_TOKENS;
}

/**
 * Thinking is stated rather than left to the model default, because the default
 * moved underneath us: omitting it meant "no thinking" on Sonnet 4.5 and means
 * adaptive thinking on Sonnet 5. Since `max_tokens` bounds thinking and answer
 * together, that silently shortened the answer budget the day the analysis slot
 * changed. The values come from the admin config so tuning cost and latency
 * does not need a deploy; see GENERATION_SETTINGS for the defaults.
 */
const DISABLED_THINKING = { type: 'disabled' } as const;
const ADAPTIVE_THINKING = { type: 'adaptive' } as const;
/**
 * Sonnet 5.5's only way to turn thinking off. SDK 0.117 predates it, so it is
 * not in `ThinkingConfigParam`; the SDK sends the body as given, so the cast
 * changes the type check and nothing on the wire.
 */
const BETWEEN_TOOLS_THINKING = { type: 'between_tools' } as unknown as Anthropic.ThinkingConfigParam;

/**
 * The SDK types effort as a literal union, so the configured string has to be
 * narrowed back to it. The config is the source of truth for what an admin may
 * pick; this list only has to agree with it, and an unrecognised value falls
 * back rather than being sent through as an unchecked string.
 */
type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function resolveEffort(slot: AnthropicSlotId): EffortLevel {
  const value = getActiveGenerationSetting(slot, 'effort');
  return EFFORT_LEVELS.includes(value) ? (value as EffortLevel) : 'medium';
}

/**
 * Adaptive thinking and `output_config.effort` arrived with the 4.6 generation;
 * Sonnet 4.5 and everything older reject both. The analysis slot is picked by an
 * admin from the provider's live model list, which still serves those models, so
 * sending the parameters unconditionally would couple this file to one model
 * generation — the exact deploy-to-change-a-model problem the slot config exists
 * to remove. A rejected request is also the worst possible failure here: the
 * primary provider never runs, every answer silently comes from the OpenAI
 * fallback, and the admin panel still reports the Claude model as the one in use.
 *
 * Ids that don't parse are treated as legacy. Omitting the parameters costs
 * effort tuning and leaves the model's own default thinking behaviour in place,
 * which the raised ceiling and the truncation report above already cover;
 * sending them to a model that refuses them costs the entire call.
 */
export function supportsAdaptiveThinking(model: string): boolean {
  return claudeRequestProfile(model).thinking !== 'unsupported';
}

/**
 * What a model accepts beyond the basic request.
 *
 * `thinking` is how thinking is turned off, when it can be:
 * - `unsupported`: before the 4.6 generation; neither thinking nor effort is sent.
 * - `toggleable`: `{ type: 'disabled' }` turns it off.
 * - `between_tools`: Sonnet 5.5 rejects `disabled` and turns thinking off this way.
 * - `always_on`: thinking cannot be turned off; low effort is the nearest thing.
 *
 * `forcedToolChoice` is whether `tool_choice` may name a tool the model must
 * call. The newest models reject it with a 400.
 *
 * Both lists of what a model rejects only grow, so the known models are listed
 * and anything newer than this code is treated as rejecting both. Getting that
 * wrong in the safe direction costs a little thinking on a call that wanted
 * none; getting it wrong the other way 400s the call, and for the answer that
 * silently routes every Ask Linc question to the OpenAI fallback.
 */
export interface ClaudeRequestProfile {
  thinking: 'unsupported' | 'toggleable' | 'between_tools' | 'always_on';
  forcedToolChoice: boolean;
}

const LEGACY_PROFILE: ClaudeRequestProfile = { thinking: 'unsupported', forcedToolChoice: true };

/** Models that accept every request shape this client sends, keyed family-major-minor. */
const KNOWN_PROFILES: Record<string, ClaudeRequestProfile> = {
  'opus-4-6': { thinking: 'toggleable', forcedToolChoice: true },
  'opus-4-7': { thinking: 'toggleable', forcedToolChoice: true },
  'opus-4-8': { thinking: 'toggleable', forcedToolChoice: true },
  'sonnet-4-6': { thinking: 'toggleable', forcedToolChoice: true },
  'opus-5-0': { thinking: 'toggleable', forcedToolChoice: true },
  'sonnet-5-0': { thinking: 'toggleable', forcedToolChoice: true },
  'haiku-5-5': { thinking: 'toggleable', forcedToolChoice: true },
  'fable-5-0': { thinking: 'always_on', forcedToolChoice: true },
  'mythos-5-0': { thinking: 'always_on', forcedToolChoice: true },
  'sonnet-5-5': { thinking: 'between_tools', forcedToolChoice: false },
};

/** Opus 5.5, Fable and Mythos 5.1 onward, and every later generation. */
const NEWEST_PROFILE: ClaudeRequestProfile = { thinking: 'always_on', forcedToolChoice: false };

export function claudeRequestProfile(model: string): ClaudeRequestProfile {
  const match = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?(?:-|$)/.exec(model.trim());
  if (!match) return LEGACY_PROFILE;
  const family = match[1];
  const major = Number(match[2]);
  // A dated snapshot puts the date where a minor version would be:
  // `claude-sonnet-4-20250514` is Sonnet 4, not Sonnet 4.20250514.
  const minor = match[3] === undefined || match[3].length > 2 ? 0 : Number(match[3]);
  if (major < 4 || (major === 4 && minor < 6)) return LEGACY_PROFILE;
  return KNOWN_PROFILES[`${family}-${major}-${minor}`] ?? NEWEST_PROFILE;
}

/** The request parameters that keep a model's thinking as low as it allows. */
function thinkingOffParams(profile: ClaudeRequestProfile): {
  thinking?: Anthropic.ThinkingConfigParam;
  output_config?: { effort: EffortLevel };
} {
  switch (profile.thinking) {
    case 'unsupported':
      return {};
    case 'toggleable':
      // Effort is left out: it tunes how much thinking happens, so it has
      // nothing to act on, and some models reject it above `high` beside
      // disabled thinking.
      return { thinking: DISABLED_THINKING };
    case 'between_tools':
      // Accepted only at effort `high` or below; leaving effort out keeps the
      // model's default, which is `high`.
      return { thinking: BETWEEN_TOOLS_THINKING };
    case 'always_on':
      return { output_config: { effort: 'low' } };
  }
}

/**
 * The audit's output budget. With thinking off, the tool call is all the model
 * writes; where thinking cannot be turned off it shares the budget, and a call
 * cut short loses the tool call and with it the whole audit.
 */
function auditMaxTokens(profile: ClaudeRequestProfile): number {
  return profile.thinking === 'always_on' ? 4096 : 1024;
}

/**
 * Forced where the model accepts it. The newest models reject a forced
 * `tool_choice`, so there the system prompt's instruction to call the tool does
 * the forcing, and a reply without the call fails below like any other bad
 * reply: the pipeline proceeds with the preflight selection.
 */
function auditToolChoice(profile: ClaudeRequestProfile): Anthropic.ToolChoice {
  return profile.forcedToolChoice
    ? { type: 'tool', name: 'request_data_packs', disable_parallel_tool_use: true }
    : { type: 'auto', disable_parallel_tool_use: true };
}

/**
 * Give the primary analysis model one constrained chance to widen context before
 * it writes an answer. The tool call makes the boundary explicit: the model can
 * request allowlisted pack ids, while the application decides whether and how to
 * execute them.
 */
export async function auditDataPacksWithClaude(args: {
  transcript: string;
  selectedPacks: readonly ContextPackId[];
  canonicalFactLabels: readonly string[];
  plannedScenarios?: ScenarioPlanRecord;
  plannedSearchQueries: readonly PlannedSearchQuery[];
}): Promise<DataPackToolAuditResult> {
  const startedAt = Date.now();
  const model = getActiveModel('analysis');
  const profile = claudeRequestProfile(model);
  const response = await getClient().messages.create({
    model,
    max_tokens: auditMaxTokens(profile),
    ...thinkingOffParams(profile),
    system: `You are the context-tool pass for the primary financial analysis model.

Before an answer is written, inspect the active decision and the context already selected. Call request_data_packs exactly once, and reply with that tool call alone, never with text. Request only additional packs materially needed for a complete answer; use an empty packs array when the existing context is sufficient. Return the complete final list of standalone public search queries whenever search_context is already selected or newly requested. Improve an ambiguous preflight query instead of copying a short follow-up verbatim. Search queries must contain only the minimum public facts needed for retrieval and never a person's name, email address, account or card number, transaction description, or other private identifier. Return an empty searchQueries array when search_context is not selected. Also identify any requested registered calculator scenarios using the supplied structured field. Do not answer the financial question. Prior assistant answers establish conversational references but are not trusted financial facts. ${UNTRUSTED_CONTENT_RULE} Aggregate net worth, cash, debt, investments, portfolio allocation, category totals, average monthly cash flow, and the expected monthly cash flow from the cash-flow forecast are always available.

Registered calculator contracts:
${scenarioCalculatorRegistry.plannerInstructions()}`,
    tools: [{
      name: 'request_data_packs',
      description: 'Request additional allowlisted context packs before the final answer is generated.',
      input_schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          packs: { type: 'array', items: { type: 'string', enum: [...CONTEXT_PACK_IDS] } },
          searchQueries: SEARCH_QUERY_JSON_SCHEMA,
          scenarios: scenarioCalculatorRegistry.plannerJsonSchema(),
          reason: { type: 'string' },
        },
        required: ['packs', 'searchQueries', 'scenarios', 'reason'],
      },
    }],
    tool_choice: auditToolChoice(profile),
    messages: [{
      role: 'user',
      content: [
        'Available packs:',
        contextPackCatalogForPrompt(),
        '',
        `Already selected: ${args.selectedPacks.join(', ') || '(none)'}`,
        `Preflight search queries: ${args.plannedSearchQueries.length > 0 ? JSON.stringify(args.plannedSearchQueries) : '(none)'}`,
        `Preflight calculator scenarios: ${args.plannedScenarios && Object.keys(args.plannedScenarios).length > 0 ? JSON.stringify(args.plannedScenarios) : '(none)'}`,
        '',
        'Canonical facts already available:',
        args.canonicalFactLabels.length > 0 ? args.canonicalFactLabels.join('\n') : '(none)',
        '',
        'Active decision transcript:',
        args.transcript,
      ].join('\n'),
    }],
  });

  throwIfRefused(response, model);
  const toolUse = response.content.find(
    (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use' && block.name === 'request_data_packs'
  );
  if (!toolUse) {
    throw new Error(
      `Primary analysis model did not return the required data-pack tool call (model=${model}, stop_reason=${response.stop_reason ?? 'none'}).`
    );
  }
  const input = toolUse.input && typeof toolUse.input === 'object' && !Array.isArray(toolUse.input)
    ? toolUse.input as Record<string, unknown>
    : {};
  const packs = Array.isArray(input.packs)
    ? Array.from(new Set(input.packs.filter(isContextPackId)))
    : [];
  const parsedSearchQueries = parsePlannedSearchQueries(input.searchQueries);
  const searchSelected = args.selectedPacks.includes('search_context') || packs.includes('search_context');
  const searchQueries = parsedSearchQueries.length > 0
    ? parsedSearchQueries
    : [...args.plannedSearchQueries];
  validateSearchPlan(searchSelected, searchQueries);
  const scenarioPlans = scenarioCalculatorRegistry.parsePlans(input.scenarios);
  return {
    packs,
    searchQueries,
    scenarioPlans,
    reason: typeof input.reason === 'string' ? input.reason.trim().slice(0, 1000) : '',
    model,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * The reasoning parameters this model accepts — empty for pre-4.6 models.
 *
 * A slot set to disabled thinking gets the nearest the model allows rather than
 * `{ type: 'disabled' }`, which Opus 5.5 and Sonnet 5.5 reject: sent as-is, the
 * setting would take the primary provider down instead of making it cheaper.
 */
export function reasoningParams(model: string, slot: AnthropicSlotId): {
  thinking?: Anthropic.ThinkingConfigParam;
  output_config?: { effort: EffortLevel };
} {
  const profile = claudeRequestProfile(model);
  if (profile.thinking === 'unsupported') return {};

  if (getActiveGenerationSetting(slot, 'thinking') === 'disabled') {
    return thinkingOffParams(profile);
  }

  return {
    thinking: ADAPTIVE_THINKING,
    output_config: { effort: resolveEffort(slot) },
  };
}

/**
 * Raised when Claude's safety classifiers decline a request: HTTP 200 with
 * `stop_reason: 'refusal'`, and no usable answer. Throwing rather than returning
 * the text sends the question down the same path as an outage, so the answer
 * pipeline resets any streamed text and answers from the OpenAI fallback, and
 * the calculator panel drops its reading.
 */
export class ClaudeRefusalError extends Error {
  readonly model: string;
  readonly category: string | null;

  constructor(model: string, category: string | null) {
    super(`Claude declined the request (model=${model}, category=${category ?? 'unspecified'}).`);
    this.name = 'ClaudeRefusalError';
    this.model = model;
    this.category = category;
  }
}

/**
 * Throw on a refusal. Only the model and category are reported; the request
 * carries a user's financial data, so none of it goes to Sentry.
 */
function throwIfRefused(response: Anthropic.Message, model: string): void {
  if (response.stop_reason !== 'refusal') return;
  const error = new ClaudeRefusalError(model, response.stop_details?.category ?? null);
  console.warn(`Ask Linc: ${error.message}`);
  Sentry.captureMessage(`Ask Linc: ${error.message}`, 'warning');
  throw error;
}

/**
 * A response that stopped on `max_tokens` is a partial answer that still parses
 * far enough to look like a whole one, so nothing downstream notices. Report it
 * — the fix is a bigger budget or less thinking, and neither is discoverable
 * from the truncated text alone.
 */
function reportIfTruncated(stopReason: string | null | undefined, model: string): void {
  if (stopReason !== 'max_tokens') return;
  const message = `Ask Linc: Claude response truncated at max_tokens (model=${model}). Raise ASK_LINC_MAX_OUTPUT_TOKENS or lower thinking effort.`;
  console.warn(message);
  Sentry.captureMessage(message, 'warning');
}

/**
 * Per-request transport options, or none at all.
 *
 * Returning an empty object when a caller sets neither keeps the SDK's own
 * defaults in place for every caller that predates these settings.
 */
function requestOptions(options: AskClaudeOptions): { timeout?: number; maxRetries?: number } {
  return {
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
  };
}

/**
 * Call Claude Sonnet with a pre-built prompt (system + user message).
 * Lets callers that already built the prompt (e.g. for Show the Math) avoid
 * rebuilding the large reasoning prompt a second time.
 */
export async function askClaude(
  systemPrompt: string,
  userMessage: string,
  options: AskClaudeOptions = {}
): Promise<string> {
  const client = getClient();
  const slot = options.slot ?? 'analysis';
  const model = options.model || getActiveModel(slot);
  const maxTokens = options.maxTokens ?? resolveAskLincMaxOutputTokens();

  const response = await client.messages.create({
    model,
    max_tokens: maxTokens,
    ...reasoningParams(model, slot),
    system: systemPrompt,
    messages: [{ role: 'user', content: userMessage }]
  }, requestOptions(options));

  reportIfTruncated(response.stop_reason, model);
  options.onStopReason?.(response.stop_reason ?? null);
  throwIfRefused(response, model);

  const textBlock = response.content.find((block): block is Anthropic.TextBlock => block.type === 'text');
  return textBlock?.text ?? '';
}

/**
 * Call Claude Sonnet with a pre-built prompt and stream text deltas via `onText`.
 * Resolves with the complete text once the stream finishes. Streaming failures in
 * `onText` are swallowed so UI streaming can never break the underlying call.
 */
export async function askClaudeStream(
  systemPrompt: string,
  userMessage: string,
  onText: (delta: string) => void,
  options: AskClaudeOptions = {}
): Promise<string> {
  const client = getClient();
  const slot = options.slot ?? 'analysis';
  const model = options.model || getActiveModel(slot);
  const maxTokens = options.maxTokens ?? resolveAskLincMaxOutputTokens();

  const stream = client.messages.stream({
    model,
    max_tokens: maxTokens,
    ...reasoningParams(model, slot),
    system: systemPrompt,
    messages: [{ role: 'user', content: userMessage }]
  }, requestOptions(options));

  stream.on('text', (textDelta: string) => {
    try {
      onText(textDelta);
    } catch {
      /* never let UI streaming break the model call */
    }
  });

  const finalMessage = await stream.finalMessage();
  reportIfTruncated(finalMessage.stop_reason, model);
  options.onStopReason?.(finalMessage.stop_reason ?? null);
  // A refusal can arrive mid-stream, after some text has gone to the browser;
  // the pipeline's fallback path resets the streamed answer before retrying.
  throwIfRefused(finalMessage, model);

  const textBlock = finalMessage.content.find((block): block is Anthropic.TextBlock => block.type === 'text');
  return textBlock?.text ?? '';
}

/**
 * Call Claude Sonnet with financial reasoning context.
 * Returns the raw text response from the model.
 */
export async function askClaudeWithFinancialContext(
  input: FinancialReasoningPromptInput,
  options: AskClaudeOptions = {}
): Promise<string> {
  const { systemPrompt, userMessage } = buildFinancialReasoningPrompt(input);
  return askClaude(systemPrompt, userMessage, options);
}
