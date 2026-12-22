import OpenAI from 'openai';
import * as Sentry from '@sentry/node';
import { getActiveModel } from './model-config';
import { createChatCompletion, openAIGenerationParams } from './openai-generation-params';
import { OPENAI_STRICT_RESPONSE_JSON_SCHEMA, restoreKeyNumberMap } from './openai-strict-response';

let client: OpenAI | null = null;

function getClient(): OpenAI {
  if (!client) {
    const apiKey = process.env.OPENAI_API_KEY || '';
    if (!apiKey) throw new Error('OPENAI_API_KEY is required for Ask Linc provider fallback.');
    client = new OpenAI({ apiKey });
  }
  return client;
}

/** Use the exact already-built context pack when the primary provider is unavailable. */
export async function askOpenAIWithPreparedPrompt(
  systemPrompt: string,
  userMessage: string,
  options: {
    /** Receives the completion's `finish_reason`, the counterpart of Claude's stop reason. */
    onFinishReason?: (finishReason: string | null) => void;
  } = {}
): Promise<string> {
  const model = getActiveModel('fallback');
  const response = await createChatCompletion(getClient(), {
    model,
    ...openAIGenerationParams('fallback', model),
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'ask_linc_response',
        strict: true,
        schema: OPENAI_STRICT_RESPONSE_JSON_SCHEMA,
      },
    },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage },
    ],
  });
  // Same blind spot as the Claude path: a length-stopped completion is a partial
  // answer that still reads like a whole one, and this path only runs when the
  // primary provider is already down.
  if (response.choices[0]?.finish_reason === 'length') {
    const warning = `Ask Linc: OpenAI fallback response truncated at its output ceiling (model=${model}). Raise ASK_LINC_MAX_OUTPUT_TOKENS.`;
    console.warn(warning);
    Sentry.captureMessage(warning, 'warning');
  }
  options.onFinishReason?.(response.choices[0]?.finish_reason ?? null);

  return restoreKeyNumberMap(response.choices[0]?.message?.content || '');
}
