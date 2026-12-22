import OpenAI from 'openai';
import * as Sentry from '@sentry/node';
import {
  ModelSlotId,
  OMIT_SETTING,
  getActiveGenerationSetting,
  getActiveNumericGenerationSetting,
  openAIWireParameters,
} from './model-config';

/** The OpenAI slots — the ones whose calls take these parameters. */
export type OpenAISlotId = Extract<
  ModelSlotId,
  'fallback' | 'profile' | 'contextPlanner' | 'transactionCategorization'
>;

/**
 * SDK 5.23 types effort as minimal through high; OpenAI has since added
 * `none`, `xhigh` and `max`. The SDK sends the body as given, so the cast
 * changes the type check and nothing on the wire.
 */
type ReasoningEffort = NonNullable<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming['reasoning_effort']>;

/**
 * The tuning parameters for one OpenAI call, ready to spread into the request.
 *
 * Each resolves to null when set to `off`, and the key is then left out of the
 * request entirely rather than sent with a default value. That distinction is
 * the point: several newer OpenAI models reject a non-default `temperature`
 * outright, so being able to send nothing is what makes the setting safe to
 * expose to an admin — and it is how the two slots that send no ceiling today
 * keep sending none until someone asks for one.
 *
 * The model decides the shape: the ceiling goes out under whichever name that
 * model accepts, and a temperature or reasoning effort it cannot honor is
 * dropped rather than turned into a failed request. An admin choosing a model
 * should not also have to know which parameter spelling it wants.
 */
export function openAIGenerationParams(slotId: OpenAISlotId, model: string): {
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  reasoning_effort?: ReasoningEffort;
} {
  const temperature = getActiveNumericGenerationSetting(slotId, 'temperature');
  const maxTokens = getActiveNumericGenerationSetting(slotId, 'maxOutputTokens');
  const reasoningEffort = getActiveGenerationSetting(slotId, 'reasoningEffort');
  const wire = openAIWireParameters(model);
  return {
    ...(temperature === null || !wire.acceptsTemperature ? {} : { temperature }),
    ...(maxTokens === null ? {} : { [wire.maxOutputTokensParameter]: maxTokens }),
    ...(reasoningEffort === OMIT_SETTING || !wire.acceptsReasoningEffort
      ? {}
      : { reasoning_effort: reasoningEffort as ReasoningEffort }),
  };
}

/**
 * Model and effort pairs this process has seen rejected. Retrying costs a round
 * trip, so a level the model refused once is left out of later calls until the
 * process restarts or an admin picks something else.
 */
const rejectedReasoningEfforts = new Set<string>();

function rejectionKey(model: string, effort: unknown): string {
  return `${model}\u0000${String(effort)}`;
}

function isReasoningEffortRejection(error: unknown): boolean {
  if (!(error instanceof OpenAI.APIError) || error.status !== 400) return false;
  return error.param === 'reasoning_effort' || /reasoning[_.]effort/i.test(error.message);
}

/**
 * Send one chat completion, keeping a rejected reasoning effort from failing
 * the call.
 *
 * Which levels a model accepts is model-dependent and published only in prose,
 * so the panel offers every level and this is where a wrong pick is absorbed:
 * the call is retried without the parameter and the rejection reported, once
 * per model and level. Without it a bad pick fails every call in the slot —
 * for the fallback, every answer that reaches it.
 */
export async function createChatCompletion(
  client: OpenAI,
  request: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming
): Promise<OpenAI.Chat.ChatCompletion> {
  const { reasoning_effort: effort, ...withoutEffort } = request;
  if (effort === undefined || effort === null) return client.chat.completions.create(request);

  const key = rejectionKey(request.model, effort);
  if (rejectedReasoningEfforts.has(key)) return client.chat.completions.create(withoutEffort);

  try {
    return await client.chat.completions.create(request);
  } catch (error) {
    if (!isReasoningEffortRejection(error)) throw error;
    rejectedReasoningEfforts.add(key);
    const message = `OpenAI ${request.model} rejected reasoning_effort=${String(effort)}; sending without it. Pick another level in the admin AI settings.`;
    console.warn(message);
    Sentry.captureMessage(message, 'warning');
    return client.chat.completions.create(withoutEffort);
  }
}

/** Forget remembered rejections. Intended for tests. */
export function resetRejectedReasoningEfforts(): void {
  rejectedReasoningEfforts.clear();
}
