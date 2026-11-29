/**
 * Which reasoning-effort and thinking levels a model accepts is model-dependent,
 * so the admin panel offers every level and the call absorbs a wrong pick. A
 * rejected level must cost one retry, not the call: for the fallback that call
 * is the answer, and a failed Gemini review reads as a passed one.
 */

process.env.GOOGLE_AI_API_KEY = 'test-key';

const mockGenerateContent = jest.fn();
const mockGetGenerativeModel = jest.fn(() => ({ generateContent: mockGenerateContent }));

jest.mock('@google/generative-ai', () => {
  const actual = jest.requireActual('@google/generative-ai');
  return {
    ...actual,
    GoogleGenerativeAI: jest.fn().mockImplementation(() => ({ getGenerativeModel: mockGetGenerativeModel })),
  };
});

jest.mock('@sentry/node', () => ({ captureMessage: jest.fn(), captureException: jest.fn() }));

jest.mock('../../prisma-client', () => ({
  getPrismaClient: () => ({ aiPromptConfig: { findUnique: jest.fn() } }),
}));

import OpenAI from 'openai';
import * as Sentry from '@sentry/node';
import { GoogleGenerativeAIFetchError } from '@google/generative-ai';
import {
  resetModelConfigCache,
  setActiveGenerationSettings,
  setActiveModelOverrides,
} from '../../openai/model-config';
import { createChatCompletion, resetRejectedReasoningEfforts } from '../../openai/openai-generation-params';
import { resetRejectedThinkingLevels, validateWithGemini } from '../../openai/response-validator';
import type { AskLincResponse } from '../../openai/structured-response';
import type { FinancialContextSnapshot } from '../../openai/types';

function effortRejection(): InstanceType<typeof OpenAI.BadRequestError> {
  return new OpenAI.BadRequestError(
    400,
    { message: "Unsupported value: 'none' is not supported with this model.", param: 'reasoning_effort' },
    "Unsupported value: 'none' is not supported with this model.",
    new Headers()
  );
}

function fakeClient(create: jest.Mock): OpenAI {
  return { chat: { completions: { create } } } as unknown as OpenAI;
}

const COMPLETION = { choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] };

const REQUEST: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
  model: 'gpt-6.2-sol',
  messages: [{ role: 'user', content: 'hi' }],
  reasoning_effort: 'none' as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming['reasoning_effort'],
};

beforeEach(() => {
  jest.clearAllMocks();
  resetRejectedReasoningEfforts();
  resetRejectedThinkingLevels();
  resetModelConfigCache();
});

describe('createChatCompletion', () => {
  it('sends the request as given when the model accepts it', async () => {
    const create = jest.fn().mockResolvedValue(COMPLETION);
    await expect(createChatCompletion(fakeClient(create), REQUEST)).resolves.toBe(COMPLETION);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ reasoning_effort: 'none' });
  });

  it('retries without a rejected effort, reports it once, and skips it afterwards', async () => {
    const create = jest.fn()
      .mockRejectedValueOnce(effortRejection())
      .mockResolvedValue(COMPLETION);

    await expect(createChatCompletion(fakeClient(create), REQUEST)).resolves.toBe(COMPLETION);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).not.toHaveProperty('reasoning_effort');
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);

    await createChatCompletion(fakeClient(create), REQUEST);
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[2][0]).not.toHaveProperty('reasoning_effort');
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
  });

  it('still tries the same level on a different model', async () => {
    const create = jest.fn()
      .mockRejectedValueOnce(effortRejection())
      .mockResolvedValue(COMPLETION);
    await createChatCompletion(fakeClient(create), REQUEST);
    await createChatCompletion(fakeClient(create), { ...REQUEST, model: 'gpt-6-luna' });
    expect(create.mock.calls[2][0]).toMatchObject({ model: 'gpt-6-luna', reasoning_effort: 'none' });
  });

  it('rethrows any other failure', async () => {
    const other = new OpenAI.BadRequestError(400, { message: 'bad schema', param: 'response_format' }, 'bad schema', new Headers());
    const create = jest.fn().mockRejectedValue(other);
    await expect(createChatCompletion(fakeClient(create), REQUEST)).rejects.toBe(other);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not retry a request that sent no effort', async () => {
    const create = jest.fn().mockRejectedValue(effortRejection());
    const { reasoning_effort: _omitted, ...withoutEffort } = REQUEST;
    await expect(createChatCompletion(fakeClient(create), withoutEffort)).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('Gemini review thinking level', () => {
  const RESPONSE = { summary: 'ok' } as unknown as AskLincResponse;
  const SNAPSHOT = {} as unknown as FinancialContextSnapshot;
  const review = () => validateWithGemini(RESPONSE, { question: 'q', snapshot: SNAPSHOT });
  const verdict = (text: string) => ({ response: { text: () => text } });
  const configOf = (call: number) =>
    (mockGetGenerativeModel.mock.calls[call] as unknown as [{ generationConfig?: Record<string, unknown> }])[0]
      .generationConfig;

  beforeEach(() => {
    setActiveModelOverrides({ validation: 'gemini-4-hydrogen' });
  });

  it('sends no generationConfig while every setting is off', async () => {
    mockGenerateContent.mockResolvedValue(verdict('{"valid": false, "issues": ["x"]}'));
    await expect(review()).resolves.toMatchObject({ valid: false, issues: ['x'] });
    expect(configOf(0)).toBeUndefined();
  });

  it('sends the chosen level as thinkingConfig.thinkingLevel', async () => {
    setActiveGenerationSettings({ validation: { thinkingLevel: 'medium' } });
    mockGenerateContent.mockResolvedValue(verdict('{"valid": true}'));
    await review();
    expect(configOf(0)).toEqual({ thinkingConfig: { thinkingLevel: 'medium' } });
  });

  it('reviews without a rejected level rather than skipping the review', async () => {
    setActiveGenerationSettings({ validation: { thinkingLevel: 'minimal', temperature: '0.3' } });
    mockGenerateContent
      .mockRejectedValueOnce(new GoogleGenerativeAIFetchError(
        '[400 Bad Request] Thinking level MINIMAL is not supported for this model.', 400, 'Bad Request'
      ))
      .mockResolvedValue(verdict('{"valid": false, "issues": ["wrong total"]}'));

    await expect(review()).resolves.toMatchObject({ valid: false, issues: ['wrong total'] });
    expect(configOf(1)).toEqual({ temperature: 0.3 });
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);

    // Remembered: the next review goes straight out without it.
    await review();
    expect(configOf(2)).toEqual({ temperature: 0.3 });
    expect(mockGenerateContent).toHaveBeenCalledTimes(3);
  });
});
