jest.mock('openai', () => {
  const create = jest.fn();
  return {
    __esModule: true,
    default: jest.fn(() => ({ chat: { completions: { create } } })),
    __mockCreate: create,
  };
});

jest.mock('../../prisma-client', () => ({
  getPrismaClient: () => ({ aiPromptConfig: { findUnique: jest.fn().mockResolvedValue(null) } }),
}));

import { resetModelConfigCache, setActiveModelOverrides } from '../../openai/model-config';
import { TransactionCategorizationService } from '../../services/transaction-categorization-service';

const mockCreate = (jest.requireMock('openai') as any).__mockCreate;

describe('TransactionCategorizationService deterministic fast path', () => {
  beforeEach(() => jest.clearAllMocks());

  it('uses provider categories without an LLM request', async () => {
    const service = new TransactionCategorizationService();
    const result = await service.categorizeTransaction({
      transaction_id: 'restaurant',
      account_id: 'checking',
      amount: 42,
      date: '2026-08-13',
      name: 'Restaurant',
      personal_finance_category: {
        primary: 'FOOD_AND_DRINK',
        detailed: 'FOOD_AND_DRINK_RESTAURANT',
      },
    });

    expect(result.transaction_type).toBe('expense');
    expect(result.categorization_method).toBe('plaid');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('classifies credit-card payments as transfers without an LLM request', async () => {
    const service = new TransactionCategorizationService();
    const result = await service.categorizeTransaction({
      transaction_id: 'payment',
      account_id: 'card',
      amount: -500,
      date: '2026-08-13',
      name: 'AUTOPAY PAYMENT',
      personal_finance_category: {
        primary: 'LOAN_PAYMENTS',
        detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT',
      },
    });

    expect(result.transaction_type).toBe('transfer_out');
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('TransactionCategorizationService model call', () => {
  // No provider category, so the deterministic path cannot settle it.
  const unsettled = {
    transaction_id: 'unsettled',
    account_id: 'checking',
    amount: 250,
    date: '2026-12-01',
    name: 'ZZQ 4471',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    resetModelConfigCache();
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: '{"transaction_type":"transfer_out","confidence":0.9,"reason":"Moved out"}' } }],
    });
  });

  it('sends the default model only parameters it accepts', async () => {
    // The gpt-6 family answers 400 to `max_tokens`. The service catches that and
    // uses the bank category, so a wrong parameter fails every call unseen.
    const result = await new TransactionCategorizationService().categorizeTransaction(unsettled);

    expect(result).toMatchObject({ transaction_type: 'transfer_out', categorization_method: 'gpt' });
    const request = mockCreate.mock.calls[0][0];
    expect(request).toMatchObject({
      model: 'gpt-6-luna',
      max_completion_tokens: 500,
      reasoning_effort: 'none',
    });
    expect(request).not.toHaveProperty('max_tokens');
    expect(request).not.toHaveProperty('temperature');
  });

  it('uses the model an admin selects', async () => {
    const { loadModelConfig } = await import('../../openai/model-config');
    await loadModelConfig(true);
    setActiveModelOverrides({ transactionCategorization: 'gpt-from-admin' });

    await new TransactionCategorizationService().categorizeTransaction(unsettled);

    expect(mockCreate.mock.calls[0][0].model).toBe('gpt-from-admin');
  });
});
