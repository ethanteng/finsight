/**
 * What the Claude client actually sends, per model, and what it does when the
 * model declines. The parameters that differ by model are the ones that 400
 * when wrong, and a 400 on the analysis slot silently routes every answer to
 * the OpenAI fallback.
 */

const mockCreate = jest.fn();
const mockStream = jest.fn();

jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    messages: { create: mockCreate, stream: mockStream },
  })),
}));

jest.mock('@sentry/node', () => ({
  captureMessage: jest.fn(),
}));

const mockSettings: { model: string; thinking: string; effort: string } = {
  model: 'claude-sonnet-5',
  thinking: 'adaptive',
  effort: 'medium',
};

jest.mock('../../openai/model-config', () => ({
  getActiveModel: jest.fn(() => mockSettings.model),
  getActiveGenerationSetting: jest.fn((_slot: string, setting: string) =>
    setting === 'thinking' ? mockSettings.thinking : mockSettings.effort
  ),
  getActiveNumericGenerationSetting: jest.fn(() => null),
}));

import {
  ClaudeRefusalError,
  askClaude,
  askClaudeStream,
  auditDataPacksWithClaude,
  reasoningParams,
} from '../../openai/claude-client';

const AUDIT_ARGS = {
  transcript: 'User: Can I afford a $600k house?',
  selectedPacks: [],
  canonicalFactLabels: [],
  plannedSearchQueries: [],
};

function toolCallResponse() {
  return {
    stop_reason: 'tool_use',
    stop_details: null,
    content: [{
      type: 'tool_use',
      id: 'toolu_1',
      name: 'request_data_packs',
      input: { packs: [], searchQueries: [], scenarios: {}, reason: 'Context is sufficient.' },
    }],
  };
}

function refusalResponse() {
  return {
    stop_reason: 'refusal',
    stop_details: { type: 'refusal', category: 'cyber', explanation: null },
    content: [{ type: 'text', text: 'Partial' }],
  };
}

beforeAll(() => {
  process.env.ANTHROPIC_API_KEY = 'test-key';
});

beforeEach(() => {
  mockCreate.mockReset();
  mockStream.mockReset();
  mockSettings.model = 'claude-sonnet-5';
  mockSettings.thinking = 'adaptive';
  mockSettings.effort = 'medium';
});

describe('reasoningParams', () => {
  it('sends adaptive thinking and the configured effort when thinking is on', () => {
    mockSettings.effort = 'high';
    expect(reasoningParams('claude-opus-5-5', 'analysis')).toEqual({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
  });

  it('turns thinking off the way each model allows', () => {
    mockSettings.thinking = 'disabled';
    expect(reasoningParams('claude-sonnet-5', 'analysis')).toEqual({ thinking: { type: 'disabled' } });
    expect(reasoningParams('claude-sonnet-5-5', 'analysis')).toEqual({ thinking: { type: 'between_tools' } });
    expect(reasoningParams('claude-opus-5-5', 'analysis')).toEqual({ output_config: { effort: 'low' } });
    expect(reasoningParams('claude-haiku-4-5-20251001', 'calculatorNarrative')).toEqual({});
  });
});

describe('auditDataPacksWithClaude', () => {
  it('forces the tool and disables thinking where the model accepts both', async () => {
    mockCreate.mockResolvedValue(toolCallResponse());
    await auditDataPacksWithClaude(AUDIT_ARGS);
    const request = mockCreate.mock.calls[0][0];
    expect(request.tool_choice).toEqual({ type: 'tool', name: 'request_data_packs', disable_parallel_tool_use: true });
    expect(request.thinking).toEqual({ type: 'disabled' });
    expect(request.max_tokens).toBe(1024);
  });

  it('asks for the tool without forcing it on Opus 5.5, at low effort with room to think', async () => {
    mockSettings.model = 'claude-opus-5-5';
    mockCreate.mockResolvedValue(toolCallResponse());
    const result = await auditDataPacksWithClaude(AUDIT_ARGS);
    const request = mockCreate.mock.calls[0][0];
    expect(request.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(request.thinking).toBeUndefined();
    expect(request.output_config).toEqual({ effort: 'low' });
    expect(request.max_tokens).toBe(4096);
    expect(request.system).toContain('Call request_data_packs exactly once');
    expect(result.model).toBe('claude-opus-5-5');
    expect(result.reason).toBe('Context is sufficient.');
  });

  it('turns thinking off with between_tools on Sonnet 5.5', async () => {
    mockSettings.model = 'claude-sonnet-5-5';
    mockCreate.mockResolvedValue(toolCallResponse());
    await auditDataPacksWithClaude(AUDIT_ARGS);
    const request = mockCreate.mock.calls[0][0];
    expect(request.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(request.thinking).toEqual({ type: 'between_tools' });
    expect(request.output_config).toBeUndefined();
  });

  it('fails when the model answers in text instead of calling the tool', async () => {
    mockSettings.model = 'claude-opus-5-5';
    mockCreate.mockResolvedValue({ stop_reason: 'end_turn', stop_details: null, content: [{ type: 'text', text: 'Sure.' }] });
    await expect(auditDataPacksWithClaude(AUDIT_ARGS)).rejects.toThrow(/stop_reason=end_turn/);
  });

  it('fails with a refusal error when the model declines', async () => {
    mockCreate.mockResolvedValue(refusalResponse());
    await expect(auditDataPacksWithClaude(AUDIT_ARGS)).rejects.toBeInstanceOf(ClaudeRefusalError);
  });
});

describe('refusals in the answer path', () => {
  it('askClaude throws with the refusal category rather than returning partial text', async () => {
    mockCreate.mockResolvedValue(refusalResponse());
    const onStopReason = jest.fn();
    const error = await askClaude('system', 'user', { onStopReason }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeRefusalError);
    expect((error as ClaudeRefusalError).category).toBe('cyber');
    expect(onStopReason).toHaveBeenCalledWith('refusal');
  });

  it('askClaudeStream throws after a mid-stream refusal', async () => {
    mockStream.mockReturnValue({
      on: jest.fn(),
      finalMessage: jest.fn().mockResolvedValue(refusalResponse()),
    });
    await expect(askClaudeStream('system', 'user', () => undefined)).rejects.toBeInstanceOf(ClaudeRefusalError);
  });

  it('askClaude still returns the text of a normal answer', async () => {
    mockCreate.mockResolvedValue({ stop_reason: 'end_turn', stop_details: null, content: [{ type: 'text', text: 'Answer' }] });
    await expect(askClaude('system', 'user')).resolves.toBe('Answer');
  });
});
