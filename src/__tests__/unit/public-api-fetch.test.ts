jest.mock('../../services/public-api/credential-store', () => ({
  readSecret: jest.fn(),
  recordFailure: jest.fn(),
  recordSuccess: jest.fn(),
}));

jest.mock('../../services/public-api/client', () => {
  class PublicApiError extends Error {
    constructor(message: string, public status?: number, public credentialRejected = false) {
      super(message);
    }
  }
  return {
    PublicApiError,
    mintAccessToken: jest.fn(),
    listAccounts: jest.fn(),
    getPortfolio: jest.fn(),
  };
});

import { fetchPublicData } from '../../services/public-api/fetch-public-data';
import { readSecret, recordFailure, recordSuccess } from '../../services/public-api/credential-store';
import {
  PublicApiError,
  getPortfolio,
  listAccounts,
  mintAccessToken,
} from '../../services/public-api/client';

const readSecretMock = readSecret as jest.MockedFunction<typeof readSecret>;
const recordFailureMock = recordFailure as jest.MockedFunction<typeof recordFailure>;
const recordSuccessMock = recordSuccess as jest.MockedFunction<typeof recordSuccess>;
const mintAccessTokenMock = mintAccessToken as jest.MockedFunction<typeof mintAccessToken>;
const listAccountsMock = listAccounts as jest.MockedFunction<typeof listAccounts>;
const getPortfolioMock = getPortfolio as jest.MockedFunction<typeof getPortfolio>;

describe('fetchPublicData observation gating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    readSecretMock.mockResolvedValue('SECRET');
    mintAccessTokenMock.mockResolvedValue('tok');
    listAccountsMock.mockResolvedValue([]);
    getPortfolioMock.mockResolvedValue({
      accountId: 'a1',
      accountType: 'TREASURY',
      totalAccountValue: 100,
      cash: null,
      positions: [],
    });
  });

  it('returns null when no secret is configured', async () => {
    readSecretMock.mockResolvedValue(null);
    await expect(fetchPublicData('user-1')).resolves.toBeNull();
    expect(mintAccessTokenMock).not.toHaveBeenCalled();
  });

  // A rejected secret must not look like "Public reported no accounts", or the
  // merge layer would suppress SnapTrade's still-working Public brokerage.
  it('marks observed:false when Public rejects the secret', async () => {
    mintAccessTokenMock.mockRejectedValue(new PublicApiError('rejected', 401, true));

    const result = await fetchPublicData('user-1');

    expect(result).toMatchObject({
      accounts: [],
      holdings: [],
      observed: false,
      credentialRejected: true,
    });
    expect(recordFailureMock).toHaveBeenCalled();
    expect(recordSuccessMock).not.toHaveBeenCalled();
  });

  it('marks observed:false when listing accounts fails', async () => {
    listAccountsMock.mockRejectedValue(new PublicApiError('unwell', 500, false));

    const result = await fetchPublicData('user-1');

    expect(result).toMatchObject({ observed: false, credentialRejected: false, accounts: [] });
    expect(recordSuccessMock).not.toHaveBeenCalled();
  });

  it('marks observed:true for a legitimate empty account list', async () => {
    listAccountsMock.mockResolvedValue([]);

    const result = await fetchPublicData('user-1');

    expect(result).toMatchObject({ observed: true, accounts: [], holdings: [], errors: [] });
    expect(recordSuccessMock).toHaveBeenCalledWith('user-1');
  });

  // After SnapTrade Public rows are dropped, a failed portfolio must still leave
  // an account row with a null balance so the snapshot can mark it unavailable.
  it('stubs a null-balance account when a portfolio read fails', async () => {
    listAccountsMock.mockResolvedValue([
      { accountId: 'ok', accountType: 'BROKERAGE' },
      { accountId: 'bad', accountType: 'TREASURY' },
    ]);
    getPortfolioMock
      .mockResolvedValueOnce({
        accountId: 'ok',
        accountType: 'BROKERAGE',
        totalAccountValue: 10,
        cash: null,
        positions: [],
      })
      .mockRejectedValueOnce(new PublicApiError('portfolio failed', 500));

    const result = await fetchPublicData('user-1');

    expect(result?.observed).toBe(true);
    expect(result?.errors).toEqual([{ accountId: 'bad', error: 'portfolio failed' }]);
    expect(result?.accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ account_id: 'public-ok', balance: expect.objectContaining({ current: 10 }) }),
      expect.objectContaining({
        account_id: 'public-bad',
        balance: { current: null, iso_currency_code: 'USD' },
      }),
    ]));
  });

  // Same class of failure as auth/list: suppressing on a total portfolio outage
  // would wipe SnapTrade's working Public brokerage for a brief Public blip.
  it('marks observed:false when every portfolio read fails', async () => {
    listAccountsMock.mockResolvedValue([
      { accountId: 'a', accountType: 'BROKERAGE' },
      { accountId: 'b', accountType: 'TREASURY' },
    ]);
    getPortfolioMock.mockRejectedValue(new PublicApiError('portfolio failed', 500));

    const result = await fetchPublicData('user-1');

    expect(result).toMatchObject({
      observed: false,
      accounts: [],
      holdings: [],
      errors: [],
      credentialRejected: false,
    });
    expect(recordSuccessMock).not.toHaveBeenCalled();
    expect(recordFailureMock).not.toHaveBeenCalled();
  });

  it('emits a brokerage Treasury bills balance beside its positions', async () => {
    listAccountsMock.mockResolvedValue([{ accountId: 'brk', accountType: 'BROKERAGE' }]);
    getPortfolioMock.mockResolvedValue({
      accountId: 'brk',
      accountType: 'BROKERAGE',
      totalAccountValue: 10_000,
      cash: 0,
      positions: [
        { symbol: 'VTI', name: 'Total Market ETF', instrumentType: 'EQUITY', quantity: 20, currentValue: 6_000, lastPrice: 300 },
      ],
      equity: [{ type: 'STOCK', value: 6_000 }, { type: 'JIKO_ACCOUNT', value: 4_000 }],
    });

    const result = await fetchPublicData('user-1');

    expect(result?.holdings).toEqual([
      expect.objectContaining({ security_id: 'public-VTI', institution_value: 6_000 }),
      expect.objectContaining({ security_id: 'public-JIKO_ACCOUNT', institution_value: 4_000, security_type: 'TREASURY' }),
    ]);
  });

  // High Yield Cash is valued from the account balance. Emitting its positions
  // as investment holdings would double-count the same dollars.
  it('does not emit holdings for High Yield Cash accounts', async () => {
    listAccountsMock.mockResolvedValue([{ accountId: 'hy', accountType: 'HIGH_YIELD' }]);
    getPortfolioMock.mockResolvedValue({
      accountId: 'hy',
      accountType: 'HIGH_YIELD',
      totalAccountValue: 50_000,
      cash: 50_000,
      positions: [
        {
          symbol: 'CASH',
          name: 'High Yield Cash',
          instrumentType: 'CASH',
          quantity: 50_000,
          currentValue: 50_000,
          lastPrice: 1,
        },
      ],
    });

    const result = await fetchPublicData('user-1');

    expect(result?.observed).toBe(true);
    expect(result?.accounts).toEqual([
      expect.objectContaining({ account_id: 'public-hy', type: 'depository', balance: expect.objectContaining({ current: 50_000 }) }),
    ]);
    expect(result?.holdings).toEqual([]);
  });
});
