import OpenAI from 'openai';
import { askOpenAIWithPreparedPrompt } from '../../openai/openai-fallback-client';

jest.mock('openai', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    chat: { completions: { create: jest.fn() } },
  })),
}));

const originalApiKey = process.env.OPENAI_API_KEY;
const originalMaxTokens = process.env.ASK_LINC_MAX_OUTPUT_TOKENS;

describe('askOpenAIWithPreparedPrompt', () => {
  afterEach(() => {
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalApiKey;
    if (originalMaxTokens === undefined) delete process.env.ASK_LINC_MAX_OUTPUT_TOKENS;
    else process.env.ASK_LINC_MAX_OUTPUT_TOKENS = originalMaxTokens;
  });

  it('reuses the prepared prompt with the strict schema and the shared output-token default', async () => {
    process.env.OPENAI_API_KEY = 'test-key';
    delete process.env.ASK_LINC_MAX_OUTPUT_TOKENS;
    delete process.env.OPENAI_FALLBACK_MODEL;
    const constructor = OpenAI as unknown as jest.Mock;
    const client = new OpenAI({ apiKey: 'inspection-only' }) as any;
    constructor.mockImplementationOnce(() => client);
    client.chat.completions.create.mockResolvedValue({
      choices: [{ message: { content: '{"summary":"ok","key_numbers":{},"insights":[],"suggested_actions":[]}' } }],
    });

    await askOpenAIWithPreparedPrompt('system prompt', 'user message');

    expect(client.chat.completions.create).toHaveBeenCalledWith(expect.objectContaining({
      // The name the default model takes; it answers 400 to `max_tokens`.
      max_completion_tokens: 16_000,
      response_format: expect.objectContaining({ type: 'json_schema' }),
      messages: [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'user message' },
      ],
    }));
  });

  it('sends the strict-compatible schema and hands back key numbers as the map', async () => {
    process.env.OPENAI_API_KEY = 'test-key';
    // The client is cached per module, so this case needs a module of its own.
    let ask!: typeof askOpenAIWithPreparedPrompt;
    const create = jest.fn().mockResolvedValue({
      choices: [{
        finish_reason: 'stop',
        message: {
          content: JSON.stringify({
            summary: 'ok',
            key_numbers: [{ name: 'total_cash', value: 24000, unit: 'usd', provenance: 'cash_total' }],
            insights: [],
            suggested_actions: [],
          }),
        },
      }],
    });
    jest.isolateModules(() => {
      const isolated = jest.requireMock('openai').default as jest.Mock;
      isolated.mockImplementationOnce(() => ({ chat: { completions: { create } } }));
      ask = jest.requireActual('../../openai/openai-fallback-client').askOpenAIWithPreparedPrompt;
    });
    const onFinishReason = jest.fn();

    const raw = await ask('system prompt', 'user message', { onFinishReason });

    const { json_schema } = create.mock.calls[0][0].response_format;
    expect(json_schema.strict).toBe(true);
    expect(json_schema.schema.properties.key_numbers.type).toBe('array');
    // Strict mode rejects a map, which is an `additionalProperties` that is a schema.
    expect(JSON.stringify(json_schema.schema)).not.toMatch(/"additionalProperties":(?!false)/);
    expect(JSON.parse(raw).key_numbers).toEqual({
      total_cash: { value: 24000, unit: 'usd', provenance: 'cash_total' },
    });
    expect(onFinishReason).toHaveBeenCalledWith('stop');
  });
});
