/**
 * On a reasoning model the completion ceiling covers the reasoning as well as
 * the plan. Raising Reasoning effort can spend it all, which lands on the
 * include-every-pack fallback with no provider error; the failure has to say
 * which setting to change.
 */

const mockCreate = jest.fn();

jest.mock('openai', () => {
  const actual = jest.requireActual('openai');
  const FakeOpenAI = jest.fn().mockImplementation(() => ({ chat: { completions: { create: mockCreate } } }));
  Object.assign(FakeOpenAI, { APIError: actual.APIError, BadRequestError: actual.BadRequestError });
  return { __esModule: true, default: FakeOpenAI };
});

const mockCaptureException = jest.fn();
jest.mock('@sentry/node', () => ({
  captureException: (error: unknown) => mockCaptureException(error),
  captureMessage: jest.fn(),
}));

jest.mock('../../prisma-client', () => ({
  getPrismaClient: () => ({ aiPromptConfig: { findUnique: jest.fn() } }),
}));

import { planContext } from '../../openai/context-planner';
import { CONTEXT_PACK_IDS } from '../../openai/context-packs';

beforeAll(() => {
  process.env.OPENAI_API_KEY = 'test-key';
});

beforeEach(() => {
  mockCreate.mockReset();
  mockCaptureException.mockReset();
});

function emptyCompletion(finishReason: string) {
  return { choices: [{ message: { content: null }, finish_reason: finishReason }] };
}

it('names the ceiling and the effort when the plan was cut off', async () => {
  mockCreate.mockResolvedValue(emptyCompletion('length'));
  const plan = await planContext({ question: 'Can I retire at 60?' });

  // Still recall-safe: every loadable pack.
  expect(plan.source).toBe('fallback_all');
  expect(plan.selectedPacks).toEqual(CONTEXT_PACK_IDS.filter((pack) => pack !== 'search_context'));
  const reported = mockCaptureException.mock.calls[0][0] as Error;
  expect(reported.message).toMatch(/output ceiling/);
  expect(reported.message).toMatch(/Max completion tokens or lower Reasoning effort/);
});

it('reports the finish reason for any other empty reply', async () => {
  mockCreate.mockResolvedValue(emptyCompletion('content_filter'));
  await planContext({ question: 'Can I retire at 60?' });
  const reported = mockCaptureException.mock.calls[0][0] as Error;
  expect(reported.message).toMatch(/finish_reason=content_filter/);
});
