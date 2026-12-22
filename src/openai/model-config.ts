/**
 * Admin-configurable LLM model selection.
 *
 * Every model the pipeline calls used to be pinned either in source or in a
 * Render environment variable, so changing one meant a deploy. The slots below
 * are stored as a JSON blob on the singleton `ai_prompt_config` row and cached
 * in memory alongside the response-tone config.
 *
 * Resolution order per slot is admin setting → environment variable → shipped
 * default, so an existing deploy keeps its env-configured model until an admin
 * overrides it, and clearing the override falls back to the env value rather
 * than to whatever this file happened to ship with.
 */

import { getPrismaClient } from '../prisma-client';

export type ModelProvider = 'anthropic' | 'openai' | 'google';

export type ModelSlotId =
  | 'analysis'
  | 'fallback'
  | 'validation'
  | 'profile'
  | 'contextPlanner'
  | 'calculatorNarrative'
  | 'transactionCategorization'
  | 'marketSynthesis';

export interface ModelSlotMeta {
  id: ModelSlotId;
  label: string;
  provider: ModelProvider;
  /** What this model does, in terms an admin can act on. */
  description: string;
  /** Environment variable consulted when no admin override is set. */
  envVar?: string;
  /** Shipped value when neither an override nor the environment supplies one. */
  shippedDefault: string;
}

export interface ProviderMeta {
  id: ModelProvider;
  label: string;
  /** Where the provider publishes its current model IDs. */
  docsUrl: string;
  /** Environment variable holding this provider's API key. */
  apiKeyEnvVars: string[];
}

export const MODEL_PROVIDERS: Record<ModelProvider, ProviderMeta> = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    docsUrl: 'https://platform.claude.com/docs/en/about-claude/models/overview',
    apiKeyEnvVars: ['ANTHROPIC_API_KEY'],
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    docsUrl: 'https://platform.openai.com/docs/models',
    apiKeyEnvVars: ['OPENAI_API_KEY'],
  },
  google: {
    id: 'google',
    label: 'Google (Gemini)',
    docsUrl: 'https://ai.google.dev/gemini-api/docs/models',
    apiKeyEnvVars: ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY'],
  },
};

export const MODEL_SLOTS: ModelSlotMeta[] = [
  {
    id: 'analysis',
    label: 'Primary analysis',
    provider: 'anthropic',
    description:
      'Audits the preflight data-pack selection through a constrained tool, then writes every Ask Linc answer. Changing this changes the safety check, voice and reasoning quality of the whole product.',
    // Matches the model the admin override has been pointing at; a cold process
    // that fails to read the config now falls back to the same model the
    // request code is tuned for rather than to the previous generation.
    shippedDefault: 'claude-sonnet-5',
  },
  {
    id: 'fallback',
    label: 'Fallback analysis',
    provider: 'openai',
    description:
      'Takes over when the primary provider errors or is unavailable. Must support JSON schema structured output.',
    envVar: 'OPENAI_FALLBACK_MODEL',
    // This and the OpenAI defaults below replaced gpt-4o, which OpenAI shuts
    // down on 2027-01-14. A default is what runs when the config row cannot be
    // read, so it has to be a model that is still served.
    shippedDefault: 'gpt-6.2-sol',
  },
  {
    id: 'validation',
    label: 'Second review',
    provider: 'google',
    description:
      'Independently checks an answer against the financial snapshot before it reaches the user. Only runs when response validation is enabled.',
    envVar: 'GEMINI_VALIDATION_MODEL',
    shippedDefault: 'gemini-3-flash-preview',
  },
  {
    id: 'profile',
    label: 'Personal context extraction',
    provider: 'openai',
    description:
      'Reads only the user message and extracts bounded, explicitly stated biographical details for “What Linc remembers about you.” The selected model must support strict JSON-schema outputs.',
    shippedDefault: 'gpt-6-luna',
  },
  {
    id: 'calculatorNarrative',
    label: 'Calculator interpretation',
    provider: 'anthropic',
    description:
      'Writes the plain-language reading of a public calculator result. It receives only the figures the deterministic engine already computed and may not state any other number — the application rejects output that does. It never sees a user account, so this slot can be a cheaper, faster model than primary analysis without affecting any answer in the product.',
    envVar: 'CALCULATOR_NARRATIVE_MODEL',
    shippedDefault: 'claude-haiku-4-5-20251001',
  },
  {
    id: 'contextPlanner',
    label: 'Context planning',
    provider: 'openai',
    description:
      'The preflight half of context planning: reads every turn in the active decision, selects the initial data packs, plans standalone public search queries, and extracts stated retirement inputs. The primary analysis model performs the second, tool-based pack and query audit. Must support JSON schema structured output.',
    // Every question waits on this call. On the same question gpt-6-luna took
    // about as long as the gpt-4o it replaced, and gpt-6.2-sol three times that.
    shippedDefault: 'gpt-6-luna',
  },
  {
    id: 'transactionCategorization',
    label: 'Transaction categorization',
    provider: 'openai',
    description:
      'Sorts a synced transaction into income, expense, transfer and so on when the bank\'s own category does not settle it. The result is saved on the transaction, and when this model fails the bank category is used instead, so a retired model here shows up as wrong categories rather than as an error.',
    shippedDefault: 'gpt-6-luna',
  },
  {
    id: 'marketSynthesis',
    label: 'Market news summary',
    provider: 'google',
    description:
      'Turns the scheduled batch of market data and headlines into the market context every user on a tier shares. When it fails, the last good summary stays in place.',
    envVar: 'GEMINI_MARKET_SYNTHESIS_MODEL',
    shippedDefault: 'gemini-3.5-flash-lite',
  },
];

const SLOT_BY_ID = new Map<string, ModelSlotMeta>(MODEL_SLOTS.map(slot => [slot.id, slot]));

/**
 * How each model is asked to generate, alongside which model it is. These were
 * constants at the call sites, which meant the parameters that most change an
 * answer's cost and latency needed a deploy to tune, while the model beside them
 * could be swapped from the panel.
 *
 * Settings hang off the slot rather than sitting in one global list, because
 * which of them exist is a property of the provider and the call: thinking only
 * means something to Claude, and the three OpenAI calls each start from a
 * different temperature.
 */
export type GenerationSettingId =
  | 'thinking'
  | 'effort'
  | 'maxOutputTokens'
  | 'temperature'
  | 'reasoningEffort'
  | 'thinkingLevel';

/**
 * The value that leaves a parameter out of the request entirely, handing the
 * decision to the provider's own default.
 *
 * This is what makes a setting safe to expose. Providers retire parameters —
 * newer OpenAI reasoning models reject a non-default `temperature`, and the
 * Claude 4.7 generation dropped it altogether — so without a way to send
 * nothing, adding a knob would hand an admin a reliable way to 400 every
 * request in a slot. It is also how the settings that are currently unsent stay
 * unsent until someone asks for them.
 */
export const OMIT_SETTING = 'off';

export interface GenerationSettingMeta {
  id: GenerationSettingId;
  label: string;
  description: string;
  kind: 'enum' | 'integer' | 'decimal';
  /** Allowed values, most economical first. Enum settings only. */
  options?: readonly string[];
  /** Inclusive bounds for a numeric setting. */
  min?: number;
  max?: number;
  /** Whether `off` is accepted, meaning the parameter is left out of the call. */
  omittable: boolean;
  envVar?: string;
  shippedDefault: string;
}

function thinkingSetting(shippedDefault: string): GenerationSettingMeta {
  return {
    id: 'thinking',
    label: 'Thinking',
    description:
      'Whether the model reasons before answering. Adaptive lets it decide per question; disabled trades answer quality for latency and cost. Never sent to models older than the 4.6 generation, which cannot accept it. Models that cannot turn thinking off (Opus 5.5, Fable and newer) run at low effort instead, and Sonnet 5.5 uses its own off switch.',
    kind: 'enum',
    options: ['adaptive', 'disabled'],
    omittable: false,
    shippedDefault,
  };
}

function effortSetting(shippedDefault: string): GenerationSettingMeta {
  return {
    id: 'effort',
    label: 'Thinking effort',
    description:
      'How much reasoning to spend before answering. Higher settings cost more tokens and take longer. Only sent while thinking is adaptive.',
    kind: 'enum',
    options: ['low', 'medium', 'high', 'xhigh', 'max'],
    omittable: false,
    shippedDefault,
  };
}

const THINKING_SETTING = thinkingSetting('adaptive');
const EFFORT_SETTING = effortSetting('medium');

function maxOutputTokensSetting(options: {
  shippedDefault: string;
  omittable: boolean;
  envVar?: string;
  description: string;
  /** Overrides the panel label where the wire parameter is not `max_tokens`. */
  label?: string;
}): GenerationSettingMeta {
  return {
    id: 'maxOutputTokens',
    label: 'Max output tokens',
    kind: 'integer',
    min: 256,
    max: 128_000,
    ...options,
  };
}

/**
 * What the OpenAI slots send this ceiling as. The o-series and GPT-5 models
 * renamed it and reject the old spelling outright, so the request adapts to
 * the selected model and the panel says so rather than naming one parameter
 * that is only sometimes the one on the wire.
 */
const OPENAI_CEILING_LABEL = 'Max completion tokens';
const OPENAI_CEILING_NOTE =
  ' Sent as `max_completion_tokens` on the o-series and GPT-5 models, which renamed the parameter, ' +
  'and as `max_tokens` on the models that still take that name.';

/** The same note for temperature, which those models accept only at their own default. */
const OPENAI_TEMPERATURE_NOTE =
  ' Not sent at all on the o-series and GPT-5 models, which accept only their own default.';

function temperatureSetting(shippedDefault: string, description: string): GenerationSettingMeta {
  return {
    id: 'temperature',
    label: 'Temperature',
    description,
    kind: 'decimal',
    min: 0,
    max: 2,
    omittable: true,
    shippedDefault,
  };
}

/**
 * Which levels a model accepts varies by model and is not published in a form
 * the application can read, so every level the provider documents is offered
 * and a rejected one is handled at the call: dropped, the call retried without
 * it, and the rejection reported to Sentry. Off unless the slot ships a level,
 * which the small structured calls do: their models default to `medium`, whose
 * reasoning costs time and can use up the output ceiling before the reply.
 */
const LEVEL_REJECTION_NOTE =
  ' Each model accepts only some levels; one it rejects is dropped, the call is retried without it, and the rejection is reported to Sentry.'
  + ' The level is then left out for that model until the server restarts, even though this panel still shows it as sent.';

/**
 * OpenAI's `reasoning_effort`. Newer models default to `medium`, which is slow
 * for the small structured calls; this is how an admin moving a slot to one of
 * them keeps the call as fast as the model it replaced.
 */
function reasoningEffortSetting(
  description: string,
  shippedDefault: string = OMIT_SETTING
): GenerationSettingMeta {
  return {
    id: 'reasoningEffort',
    label: 'Reasoning effort',
    description: description
      + ' Not sent to models that do not reason, such as gpt-4o. On the models that do, Max completion tokens covers the reasoning as well as the reply, so raise it before raising the effort.'
      + LEVEL_REJECTION_NOTE,
    kind: 'enum',
    options: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    omittable: true,
    shippedDefault,
  };
}

/** Gemini's thinking level, the counterpart of OpenAI's reasoning effort. */
function thinkingLevelSetting(description: string): GenerationSettingMeta {
  return {
    id: 'thinkingLevel',
    label: 'Thinking level',
    description: description + LEVEL_REJECTION_NOTE,
    kind: 'enum',
    options: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    omittable: true,
    shippedDefault: OMIT_SETTING,
  };
}

/** The settings each slot exposes, in the order the panel should show them. */
export const SLOT_GENERATION_SETTINGS: Record<ModelSlotId, GenerationSettingMeta[]> = {
  analysis: [
    THINKING_SETTING,
    EFFORT_SETTING,
    maxOutputTokensSetting({
      shippedDefault: '16000',
      // Anthropic requires the parameter, so there is no provider default to
      // hand back to.
      omittable: false,
      envVar: 'ASK_LINC_MAX_OUTPUT_TOKENS',
      description:
        'Ceiling on a single answer. While thinking is adaptive this budget covers the reasoning and the answer together, so a low value truncates long answers — truncation is reported to Sentry when it happens.',
    }),
  ],
  fallback: [
    temperatureSetting(
      '0.2',
      'How much the wording varies between identical questions.' + OPENAI_TEMPERATURE_NOTE
    ),
    maxOutputTokensSetting({
      shippedDefault: '16000',
      omittable: true,
      envVar: 'ASK_LINC_MAX_OUTPUT_TOKENS',
      label: OPENAI_CEILING_LABEL,
      description:
        'Ceiling on a single answer from the fallback provider. Truncation is reported to Sentry when it happens.'
        + OPENAI_CEILING_NOTE,
    }),
    reasoningEffortSetting(
      'How much the fallback model reasons before writing the answer. It runs only when the primary provider fails, so quality matters more than speed.'
    ),
  ],
  validation: [
    temperatureSetting(
      OMIT_SETTING,
      'How much the review varies between identical answers. Currently not sent at all, leaving Gemini its own default.'
    ),
    maxOutputTokensSetting({
      shippedDefault: OMIT_SETTING,
      omittable: true,
      description:
        'Ceiling on the review. The review is a short JSON verdict, so this is only worth setting to bound a runaway response.',
    }),
    thinkingLevelSetting(
      'How much Gemini thinks before reviewing. Higher levels may catch more and take longer; the user waits on the review.'
    ),
  ],
  profile: [
    temperatureSetting(
      '0.1',
      'How much the structured personal-context patch varies between identical user messages. '
        + 'Low values keep unchanged details stable.' + OPENAI_TEMPERATURE_NOTE
    ),
    maxOutputTokensSetting({
      shippedDefault: OMIT_SETTING,
      omittable: true,
      label: OPENAI_CEILING_LABEL,
      description:
        'Ceiling on the small structured personal-context patch. The application rejects malformed '
        + 'or incomplete output instead of storing it.' + OPENAI_CEILING_NOTE,
    }),
    reasoningEffortSetting(
      'How much the model reasons before extracting details. This is a small, frequent task, so the lowest level the model accepts is usually right.',
      'low'
    ),
  ],
  calculatorNarrative: [
    // Off by default. This slot restates figures the engine already computed
    // in plain language; the reasoning budget buys nothing here and the page
    // is waiting on the response.
    thinkingSetting('disabled'),
    effortSetting('low'),
    maxOutputTokensSetting({
      shippedDefault: '2000',
      // Anthropic requires the parameter, so there is no provider default to
      // hand back to.
      omittable: false,
      description:
        'Ceiling on one calculator interpretation. The response is a small fixed JSON object, so this only has to be large enough for a few short paragraphs; a truncated one is rejected rather than shown.',
    }),
  ],
  contextPlanner: [
    temperatureSetting(
      '0',
      'How much routing varies between identical decisions. Zero is deliberate: context selection '
        + 'and extracted inputs should be stable.' + OPENAI_TEMPERATURE_NOTE
    ),
    maxOutputTokensSetting({
      // Covers the default model's reasoning as well as the plan itself.
      shippedDefault: '4000',
      omittable: true,
      label: OPENAI_CEILING_LABEL,
      description:
        'Ceiling on the structured context plan. The response is a small fixed JSON object.'
        + OPENAI_CEILING_NOTE,
    }),
    reasoningEffortSetting(
      'How much the planner reasons before choosing context. It runs before every answer, so each level up adds to how long every question waits.',
      'low'
    ),
  ],
  transactionCategorization: [
    temperatureSetting(
      '0.1',
      'How much the category varies between identical transactions.' + OPENAI_TEMPERATURE_NOTE
    ),
    maxOutputTokensSetting({
      shippedDefault: '500',
      omittable: true,
      label: OPENAI_CEILING_LABEL,
      description:
        'Ceiling on one category. The response is a one-line JSON object; a truncated one is discarded and the bank category used.'
        + OPENAI_CEILING_NOTE,
    }),
    reasoningEffortSetting(
      'How much the model reasons before choosing a category. It runs once per unsettled transaction during a sync, so none is usually right.',
      'none'
    ),
  ],
  marketSynthesis: [
    temperatureSetting('0.3', 'How much the wording varies between identical batches of market data.'),
    maxOutputTokensSetting({
      shippedDefault: '65536',
      omittable: true,
      description:
        'Ceiling on one market summary. The shipped value is the default model\'s own limit, so the full summary fits.',
    }),
  ],
};

const GENERATION_SETTING_IDS: readonly GenerationSettingId[] = [
  'thinking',
  'effort',
  'maxOutputTokens',
  'temperature',
  'reasoningEffort',
  'thinkingLevel',
];

export function isGenerationSettingId(value: string): value is GenerationSettingId {
  return (GENERATION_SETTING_IDS as readonly string[]).includes(value);
}

/** The settings this slot exposes, or an empty list for a slot with none. */
export function generationSettingsForSlot(slotId: ModelSlotId): GenerationSettingMeta[] {
  return SLOT_GENERATION_SETTINGS[slotId] ?? [];
}

function findSetting(
  slotId: ModelSlotId,
  settingId: GenerationSettingId
): GenerationSettingMeta | undefined {
  return generationSettingsForSlot(slotId).find(setting => setting.id === settingId);
}

/**
 * Whether a value is usable for this setting. Shared by the save path, which
 * reports the reason, and the load path, which silently drops anything a stored
 * blob should not be able to push into a provider call.
 */
export function isValidGenerationSettingValue(
  setting: GenerationSettingMeta,
  value: string
): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === OMIT_SETTING) return setting.omittable;
  if (setting.kind === 'enum') return (setting.options ?? []).includes(trimmed);
  const pattern = setting.kind === 'integer' ? /^\d+$/ : /^\d+(\.\d+)?$/;
  if (!pattern.test(trimmed)) return false;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return false;
  if (setting.min !== undefined && parsed < setting.min) return false;
  if (setting.max !== undefined && parsed > setting.max) return false;
  return true;
}

export function isModelSlotId(value: string): value is ModelSlotId {
  return SLOT_BY_ID.has(value);
}

/**
 * A model ID an admin could plausibly mean. Deliberately permissive on
 * characters — providers add naming schemes faster than a strict pattern can
 * track — but strict about the shape, so a pasted sentence or URL is rejected
 * before it reaches a provider.
 */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{1,127}$/;

export function isPlausibleModelId(value: string): boolean {
  return MODEL_ID_PATTERN.test(value.trim());
}

/**
 * OpenAI model families that renamed the output ceiling to
 * `max_completion_tokens` and accept only their own sampling temperature.
 *
 * Sending the older names to one of these is a 400, not a warning, so the slot
 * fails every call until someone reads the logs: pointing the context planner
 * at gpt-5 silently turned every plan into "include every context pack" until
 * the request started adapting. GPT-5 and later are matched as a family rather
 * than listed, so the next model an admin selects does not repeat it.
 *
 * Admin model ids may carry fine-tune or provider prefixes (`ft:gpt-5:…`,
 * `openai/gpt-5`). The family check runs on the bare model segment so those
 * spellings follow the same wire shape as an unprefixed id.
 */
function bareOpenAIModelId(model: string): string {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return normalized;
  if (normalized.includes('/')) {
    return normalized.slice(normalized.lastIndexOf('/') + 1);
  }
  // Fine-tune ids look like ft:<base>:<org>:… — use the first gpt-/o-segment.
  if (normalized.includes(':')) {
    const segment = normalized
      .split(':')
      .find(part => /^(?:o\d|gpt-)/.test(part));
    if (segment) return segment;
  }
  return normalized;
}

/**
 * The request shape one OpenAI model accepts. Lives here rather than beside the
 * request builder because the admin panel reports it too: an admin who selects
 * a model should be able to read what that choice does to the parameters
 * without inferring it from a model id.
 */
export function openAIWireParameters(model: string): {
  maxOutputTokensParameter: 'max_tokens' | 'max_completion_tokens';
  acceptsTemperature: boolean;
  /** The reasoning models are the same family; earlier models reject the parameter. */
  acceptsReasoningEffort: boolean;
} {
  const reasoningFamily = /^(?:o\d|gpt-(?:[5-9]|\d{2,}))/.test(bareOpenAIModelId(model));
  return {
    maxOutputTokensParameter: reasoningFamily ? 'max_completion_tokens' : 'max_tokens',
    acceptsTemperature: !reasoningFamily,
    acceptsReasoningEffort: reasoningFamily,
  };
}

/** The value used when an admin has set no override for this slot. */
export function slotDefault(slot: ModelSlotMeta): string {
  const fromEnv = slot.envVar ? (process.env[slot.envVar] ?? '').trim() : '';
  return fromEnv.length > 0 ? fromEnv : slot.shippedDefault;
}

/** The value used when an admin has set no override for this setting. */
export function generationSettingDefault(setting: GenerationSettingMeta): string {
  const fromEnv = setting.envVar ? (process.env[setting.envVar] ?? '').trim() : '';
  // An env value that is out of range is a misconfiguration, not an intent to
  // break the pipeline; fall through to the shipped value rather than honour it.
  if (fromEnv.length > 0 && isValidGenerationSettingValue(setting, fromEnv)) return fromEnv;
  return setting.shippedDefault;
}

export type ModelOverrides = Partial<Record<ModelSlotId, string>>;
export type GenerationSettingOverrides = Partial<
  Record<ModelSlotId, Partial<Record<GenerationSettingId, string>>>
>;

const CACHE_TTL_MS = 60_000;

let cachedOverrides: ModelOverrides = {};
let cachedGenerationSettings: GenerationSettingOverrides = {};

/**
 * Freshness is tracked per concern rather than once for the row, because the two
 * are written independently. A save that carries only models — a client from
 * before generation settings existed, or one mid-rolling-deploy — refreshes the
 * model cache and must not thereby mark the settings cache current: on a cold
 * instance that would leave it empty while suppressing the reload that would
 * have filled it, so every request for the next minute would quietly run on
 * defaults instead of the overrides sitting in the database.
 */
let overridesLoadedAt = 0;
let generationSettingsLoadedAt = 0;

/**
 * Slot ids that were renamed in place. Stored admin overrides keep the old key
 * until the next save, so reads must map them or the deploy silently falls back
 * to the shipped default.
 */
const LEGACY_SLOT_IDS: Record<string, ModelSlotId> = {
  retirementInputs: 'contextPlanner',
};

function readModelOverride(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || !isPlausibleModelId(trimmed)) return null;
  return trimmed;
}

/**
 * Keep only recognised slots with plausible values. A stored blob that predates
 * a slot rename, or that someone edited in the database, must not be able to
 * push an unusable model ID into a provider call.
 */
function normalizeOverrides(raw: unknown): ModelOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const result: ModelOverrides = {};
  for (const [key, value] of Object.entries(record)) {
    if (!isModelSlotId(key)) continue;
    const model = readModelOverride(value);
    if (model) result[key] = model;
  }
  for (const [legacyKey, slotId] of Object.entries(LEGACY_SLOT_IDS)) {
    if (result[slotId] !== undefined) continue;
    const model = readModelOverride(record[legacyKey]);
    if (model) result[slotId] = model;
  }
  return result;
}

/**
 * The generation-settings counterpart of `normalizeOverrides`, over a blob that
 * is nested one level deeper: slot -> setting -> value.
 */
function normalizeGenerationSettings(raw: unknown): GenerationSettingOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const result: GenerationSettingOverrides = {};

  const readSlotSettings = (slotId: ModelSlotId, slotValue: unknown) => {
    if (!slotValue || typeof slotValue !== 'object' || Array.isArray(slotValue)) return;
    const perSlot: Partial<Record<GenerationSettingId, string>> = {};
    for (const [settingKey, value] of Object.entries(slotValue as Record<string, unknown>)) {
      if (!isGenerationSettingId(settingKey)) continue;
      if (typeof value !== 'string') continue;
      // A setting this slot does not expose has no call site to reach, so a
      // stored value for it is stale config rather than an instruction.
      const setting = findSetting(slotId, settingKey);
      if (!setting) continue;
      const trimmed = value.trim();
      if (!isValidGenerationSettingValue(setting, trimmed)) continue;
      perSlot[settingKey] = trimmed;
    }
    if (Object.keys(perSlot).length > 0) result[slotId] = perSlot;
  };

  for (const [slotKey, slotValue] of Object.entries(record)) {
    if (!isModelSlotId(slotKey)) continue;
    readSlotSettings(slotKey, slotValue);
  }
  for (const [legacyKey, slotId] of Object.entries(LEGACY_SLOT_IDS)) {
    if (result[slotId] !== undefined) continue;
    readSlotSettings(slotId, record[legacyKey]);
  }
  return result;
}

/**
 * Synchronously resolve one generation setting. Same resolution order and same
 * cold-process guarantee as `getActiveModel`. Returns `off` when the parameter
 * should be left out of the request entirely.
 */
export function getActiveGenerationSetting(
  slotId: ModelSlotId,
  settingId: GenerationSettingId
): string {
  const setting = findSetting(slotId, settingId);
  if (!setting) throw new Error(`Unknown generation setting: ${slotId}.${settingId}`);
  return cachedGenerationSettings[slotId]?.[settingId] ?? generationSettingDefault(setting);
}

/**
 * Resolve a numeric generation setting, or null when it is omitted. Callers
 * spread the parameter in only when this returns a number, so `off` and an
 * unparseable stored value both mean "do not send it".
 */
export function getActiveNumericGenerationSetting(
  slotId: ModelSlotId,
  settingId: GenerationSettingId
): number | null {
  const value = getActiveGenerationSetting(slotId, settingId);
  if (value === OMIT_SETTING) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Every slot's settings with their resolved values, for the admin panel. */
/**
 * What a stored setting becomes in a request to the slot's active model.
 *
 * The stored value is not always what goes on the wire: an OpenAI reasoning
 * model renames the ceiling and refuses a temperature. Reporting only the
 * stored value would let the panel say it is sending a parameter the model
 * never receives, so each setting carries the resolved form alongside it.
 * Slots whose provider needs no adaptation carry nothing and read as before.
 */
function wireShapeForSetting(
  slot: ModelSlotMeta,
  settingId: GenerationSettingId,
): { wireParameter?: string; droppedByModel?: boolean } {
  if (slot.provider === 'google' && settingId === 'thinkingLevel') {
    return { wireParameter: 'thinkingConfig.thinkingLevel' };
  }
  if (slot.provider !== 'openai') return {};
  const wire = openAIWireParameters(getActiveModel(slot.id));
  if (settingId === 'maxOutputTokens') return { wireParameter: wire.maxOutputTokensParameter };
  if (settingId === 'temperature') {
    return wire.acceptsTemperature ? { wireParameter: 'temperature' } : { droppedByModel: true };
  }
  if (settingId === 'reasoningEffort') {
    return wire.acceptsReasoningEffort ? { wireParameter: 'reasoning_effort' } : { droppedByModel: true };
  }
  return {};
}

export function getActiveGenerationSettings(): Array<{
  slotId: ModelSlotId;
  settings: Array<
    GenerationSettingMeta & {
      value: string;
      isOverridden: boolean;
      defaultValue: string;
      wireParameter?: string;
      droppedByModel?: boolean;
    }
  >;
}> {
  return MODEL_SLOTS.map(slot => ({
    slotId: slot.id,
    settings: generationSettingsForSlot(slot.id).map(setting => {
      const defaultValue = generationSettingDefault(setting);
      const override = cachedGenerationSettings[slot.id]?.[setting.id];
      return {
        ...setting,
        defaultValue,
        value: override ?? defaultValue,
        isOverridden: override !== undefined,
        ...wireShapeForSetting(slot, setting.id),
      };
    }),
  }));
}

/** Update the cache immediately after an admin edit. */
export function setActiveGenerationSettings(raw: unknown): GenerationSettingOverrides {
  cachedGenerationSettings = normalizeGenerationSettings(raw);
  generationSettingsLoadedAt = Date.now();
  return cachedGenerationSettings;
}

/**
 * Synchronously resolve the model for a slot from the cached config. Falls back
 * to the environment/shipped default until `loadModelConfig()` has run, so a
 * cold process still calls a working model.
 */
export function getActiveModel(slotId: ModelSlotId): string {
  const slot = SLOT_BY_ID.get(slotId);
  if (!slot) throw new Error(`Unknown model slot: ${slotId}`);
  return cachedOverrides[slotId] ?? slotDefault(slot);
}

/** Every slot's resolved model plus whether an admin override is in play. */
export function getActiveModelConfig(): Array<
  ModelSlotMeta & { model: string; isOverridden: boolean; defaultModel: string }
> {
  return MODEL_SLOTS.map(slot => {
    const defaultModel = slotDefault(slot);
    const override = cachedOverrides[slot.id];
    return {
      ...slot,
      defaultModel,
      model: override ?? defaultModel,
      isOverridden: override !== undefined,
    };
  });
}

/** Update the cache immediately after an admin edit. */
export function setActiveModelOverrides(raw: unknown): ModelOverrides {
  cachedOverrides = normalizeOverrides(raw);
  overridesLoadedAt = Date.now();
  return cachedOverrides;
}

/**
 * Load model overrides from the database into the cache. Never throws — on any
 * failure the existing cache (or the env/shipped defaults) is preserved so the
 * pipeline always has a model to call.
 */
export async function loadModelConfig(force = false): Promise<ModelOverrides> {
  // Whichever half is staler decides: one row and one query fill both, so
  // reloading a still-fresh half costs nothing and leaving a stale one costs a
  // minute of wrong config.
  const loadedAt = Math.min(overridesLoadedAt, generationSettingsLoadedAt);
  if (!force && Date.now() - loadedAt < CACHE_TTL_MS) {
    return cachedOverrides;
  }

  try {
    const prisma = getPrismaClient();
    const row = await prisma.aiPromptConfig.findUnique({
      where: { id: AI_PROMPT_CONFIG_ID_FOR_MODELS },
      select: { models: true, generationSettings: true },
    });
    cachedOverrides = normalizeOverrides(row?.models);
    cachedGenerationSettings = normalizeGenerationSettings(row?.generationSettings);
  } catch (error) {
    console.warn('Failed to load model config; using cached/default values:', error);
  }

  overridesLoadedAt = Date.now();
  generationSettingsLoadedAt = overridesLoadedAt;
  return cachedOverrides;
}

/**
 * Duplicated rather than imported from prompt-config to keep this module free of
 * a cycle: prompt-config imports nothing from here, and the admin routes import
 * both.
 */
const AI_PROMPT_CONFIG_ID_FOR_MODELS = 'global';

/** Reset the in-memory cache. Intended for tests. */
export function resetModelConfigCache(): void {
  cachedOverrides = {};
  cachedGenerationSettings = {};
  overridesLoadedAt = 0;
  generationSettingsLoadedAt = 0;
}
