/**
 * /api/v1: what another app can read with an API key, and what it cannot do.
 */

import express from 'express';
import request from 'supertest';

const prisma: Record<string, any> = {
  apiKey: { findUnique: jest.fn(), updateMany: jest.fn() },
  user: { findUnique: jest.fn() },
  account: { findMany: jest.fn() },
  manualAccount: { findMany: jest.fn() },
  accessToken: { findMany: jest.fn() },
  financialSummarySnapshot: { findUnique: jest.fn(), updateMany: jest.fn() },
  financialSummaryHistory: { findMany: jest.fn() },
};

jest.mock('../../prisma-client', () => ({ getPrismaClient: () => prisma }));
// The history service opens its own client.
jest.mock('@prisma/client', () => ({
  ...jest.requireActual('@prisma/client'),
  PrismaClient: jest.fn().mockImplementation(() => prisma),
}));
jest.mock('../../profile/manager', () => ({
  ProfileManager: jest.fn().mockImplementation(() => ({
    getOriginalProfile: jest.fn().mockResolvedValue(''),
    extractHomeData: jest.fn().mockReturnValue({ address: null, value: null }),
  })),
}));
jest.mock('../../services/financial-revision-service', () => ({
  FinancialRevisionService: { isPending: () => false },
}));

import { requireAuth } from '../../auth/middleware';
import { generateToken } from '../../auth/utils';
import v1Routes from '../../routes/v1';
import { hashApiKey } from '../../services/api-keys';
import { buildAccountDisplayBalances } from '../../services/finances-overview-service';
import { buildTransactionSummary } from '../../services/transaction-summary-service';

const app = express();
app.use('/api/v1', v1Routes);
app.get('/api/private', requireAuth, (_req, res) => { res.json({ reached: true }); });

const KEY = `linc_${'a'.repeat(64)}`;
const owner = {
  id: 'user-1', email: 'user@example.com', tier: 'premium', isActive: true,
  subscriptionStatus: 'inactive', emailVerificationPending: false,
};
let keyRow: any;
let snapshot: any;

const get = (path: string, key = KEY) => request(app).get(path).set('Authorization', `Bearer ${key}`);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  // A new key id per test gives each its own rate-limit window.
  keyRow = { id: `key-${expect.getState().currentTestName}`.slice(-60), revokedAt: null, user: owner };
  prisma.apiKey.findUnique.mockImplementation(async ({ where }: any) => (where.keyHash === hashApiKey(KEY) ? keyRow : null));
  prisma.apiKey.updateMany.mockResolvedValue({ count: 1 });
  prisma.user.findUnique.mockResolvedValue({ timeZone: 'America/New_York', monthlyIncomeOverride: null, monthlyExpenseOverride: null });
  prisma.account.findMany.mockResolvedValue([{ plaidAccountId: 'chk-1', name: 'Everyday checking' }]);
  prisma.manualAccount.findMany.mockResolvedValue([]);
  prisma.accessToken.findMany.mockResolvedValue([]);
  snapshot = {
    computedAt: new Date('2026-12-20T18:00:00.000Z'),
    asOf: new Date('2026-12-20T12:00:00.000Z'),
    status: 'current',
    reportingCurrency: 'USD',
    financialOverview: { netWorth: 20500, totalCash: 1000, totalInvestments: 20000, totalDebt: 500, homeValue: null },
    investmentPortfolio: {},
    accounts: [
      { account_id: 'chk-1', name: 'CHECKING 123', type: 'depository', subtype: 'checking', source: 'plaid', institution: 'Bank', mask: '1234', balance: { current: 1000, iso_currency_code: 'USD' }, lastSyncedAt: '2026-12-20T12:00:00.000Z' },
      { account_id: 'card-1', name: 'Card', type: 'credit', subtype: 'credit card', source: 'plaid', institution: 'Bank', balance: { current: 500, iso_currency_code: 'USD' } },
      { account_id: 'snaptrade-b1', name: 'Brokerage', type: 'investment', subtype: 'brokerage', source: 'snaptrade', balance: { current: 20000 } },
    ],
    transactions: [],
    meta: { accountDisplayBalances: { 'chk-1': 1000, 'card-1': 500, 'snaptrade-b1': 20000 } },
  };
  prisma.financialSummarySnapshot.findUnique.mockImplementation(async () => snapshot);
  prisma.financialSummaryHistory.findMany.mockResolvedValue([]);
});

afterEach(() => jest.restoreAllMocks());

describe('API key access', () => {
  it('refuses a request with no key, a malformed key, an unknown key and a revoked key the same way', async () => {
    const refused = { error: 'A valid API key is required.' };
    const none = await request(app).get('/api/v1/summary');
    const malformed = await get('/api/v1/summary', 'not-a-key');
    expect(prisma.apiKey.findUnique).not.toHaveBeenCalled();
    const unknown = await get('/api/v1/summary', `linc_${'b'.repeat(64)}`);
    keyRow.revokedAt = new Date();
    const revoked = await get('/api/v1/summary');
    for (const response of [none, malformed, unknown, revoked]) {
      expect(response.status).toBe(401);
      expect(response.body).toEqual(refused);
    }
    expect(prisma.financialSummarySnapshot.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a signed-in session, which is not a key', async () => {
    const session = generateToken({ userId: 'user-1', email: owner.email, tier: 'premium' });
    expect((await get('/api/v1/summary', session)).status).toBe(401);
  });

  it('does not open any other route', async () => {
    expect((await get('/api/private')).status).toBe(401);
  });

  it.each([
    ['deactivated', { isActive: false }, 401],
    ['lapsed', { subscriptionStatus: 'canceled' }, 401],
    ['unverified', { emailVerificationPending: true }, 403],
  ])('refuses a %s account, as the app does', async (_label, change, status) => {
    keyRow.user = { ...owner, ...change };
    expect((await get('/api/v1/summary')).status).toBe(status);
  });

  it.each(['post', 'put', 'patch', 'delete'] as const)('has nothing to %s', async method => {
    const response = await request(app)[method]('/api/v1/summary').set('Authorization', `Bearer ${KEY}`);
    expect(response.status).toBe(404);
  });

  it('limits each key to 60 requests a minute', async () => {
    const statuses = [];
    for (let index = 0; index < 61; index++) statuses.push((await get('/api/v1/history')).status);
    expect(statuses.slice(0, 60).every(status => status === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });

  it('answers even when recording the use fails', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    prisma.apiKey.updateMany.mockRejectedValue(new Error('database busy'));
    expect((await get('/api/v1/summary')).status).toBe(200);
  });
});

describe('GET /api/v1/summary', () => {
  it('reports the Finances page totals and each account', async () => {
    const response = await get('/api/v1/summary');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toMatchObject({
      currency: 'USD', netWorth: 20500, cash: 1000, investments: 20000, debt: 500, homeValue: null,
      computedAt: '2026-12-20T18:00:00.000Z', oldestSourceAsOf: '2026-12-20T12:00:00.000Z', netWorthLeavesOut: [],
    });
    expect(response.body.accounts).toEqual([
      { id: 'chk-1', name: 'Everyday checking', institution: 'Bank', group: 'cash', type: 'checking', balance: 1000, currency: 'USD', asOf: '2026-12-20T12:00:00.000Z', isStale: false },
      expect.objectContaining({ id: 'snaptrade-b1', group: 'investments', balance: 20000 }),
      expect.objectContaining({ id: 'card-1', group: 'debt', balance: 500 }),
    ]);
    // Account numbers stay in the app.
    expect(JSON.stringify(response.body)).not.toContain('1234');
  });

  it('labels connected investments with the valuation currency and manual balances with their native currency', async () => {
    snapshot.accounts = [
      { account_id: 'broker', name: 'Brokerage', type: 'investment', source: 'snaptrade', balance: { current: 12000, iso_currency_code: 'CAD' } },
      { account_id: 'manual-1', name: 'Entered investment', type: 'investment', source: 'manual', balance: { current: 500, iso_currency_code: 'CAD' } },
      { account_id: 'foreign-cash', type: 'depository', subtype: 'checking', balance: { current: 80, iso_currency_code: 'EUR' } },
    ];
    snapshot.meta = { accountDisplayBalances: buildAccountDisplayBalances(snapshot.accounts, [
      { account_id: 'broker', institution_value: 9000, iso_currency_code: 'USD' },
    ], 'USD') };
    const response = await get('/api/v1/summary');
    expect(response.status).toBe(200);
    expect(response.body.accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'broker', balance: 9000, currency: 'USD' }),
      expect.objectContaining({ id: 'manual-1', balance: 500, currency: 'CAD' }),
      expect.objectContaining({ id: 'foreign-cash', balance: 80, currency: 'EUR' }),
    ]));
  });

  describe('a zero nothing reports to', () => {
    const only = (accounts: any[], overview: Record<string, number | null>) => {
      snapshot.accounts = accounts;
      snapshot.meta = { accountDisplayBalances: Object.fromEntries(accounts.map(account => [account.account_id, account.balance.current])) };
      snapshot.financialOverview = { netWorth: 0, totalCash: 0, totalInvestments: 0, totalDebt: 0, homeValue: null, ...overview };
    };
    const usd = (current: number | null) => ({ current, iso_currency_code: 'USD' });
    const checking = { account_id: 'chk-1', type: 'depository', subtype: 'checking', source: 'plaid', balance: usd(1000) };
    const card = { account_id: 'card-1', type: 'credit', subtype: 'credit card', source: 'plaid', balance: usd(0) };

    it('is unknown when no account of that kind is linked or entered', async () => {
      only([checking], { netWorth: 1000, totalCash: 1000 });
      expect((await get('/api/v1/summary')).body).toMatchObject({
        netWorth: 1000, cash: 1000, investments: null, debt: null, netWorthLeavesOut: ['investments', 'debt'],
      });
    });

    it('is a fact when an account of that kind says so', async () => {
      only([checking, card], { netWorth: 1000, totalCash: 1000 });
      expect((await get('/api/v1/summary')).body).toMatchObject({ investments: null, debt: 0, netWorthLeavesOut: ['investments'] });
    });

    it('is a fact when the user entered it', async () => {
      only([{ account_id: 'manual-1', name: 'Savings', type: 'depository', subtype: 'savings', source: 'manual', balance: usd(0) }], {});
      expect((await get('/api/v1/summary')).body).toMatchObject({ netWorth: 0, cash: 0, debt: null });
    });

    it('is unknown when the only account of that kind has no readable balance, or one in another currency', async () => {
      only([checking, { ...card, balance: usd(null) }], { netWorth: 1000, totalCash: 1000 });
      expect((await get('/api/v1/summary')).body.debt).toBeNull();
      only([checking, { ...card, balance: { current: 80, iso_currency_code: 'EUR' } }], { netWorth: 1000, totalCash: 1000 });
      expect((await get('/api/v1/summary')).body.debt).toBeNull();
    });

    it('keeps an overdrawn account at zero cash and its overdraft as debt', async () => {
      only([{ ...checking, balance: usd(-50) }], { netWorth: -50, totalDebt: 50 });
      expect((await get('/api/v1/summary')).body).toMatchObject({ netWorth: -50, cash: 0, debt: 50, investments: null });
    });

    it('leaves no net worth to state when nothing is linked', async () => {
      only([], {});
      expect((await get('/api/v1/summary')).body).toMatchObject({ netWorth: null, cash: null, investments: null, debt: null });
    });

    it.each([300000, 0])('keeps a known home value of %s in net worth even without accounts', async homeValue => {
      only([], { homeValue, netWorth: homeValue });
      expect((await get('/api/v1/summary')).body).toMatchObject({
        homeValue, netWorth: homeValue, cash: null, investments: null, debt: null,
        netWorthLeavesOut: ['cash', 'investments', 'debt'],
      });
    });
  });

  it('says when a connection needs repair, since its balances stop moving', async () => {
    prisma.accessToken.findMany.mockResolvedValue([{ id: 't1', lastError: 'ITEM_LOGIN_REQUIRED', institutionName: 'Bank' }]);
    const response = await get('/api/v1/summary');
    expect(response.body.warnings).toContainEqual(expect.objectContaining({ code: 'reconnect-required' }));
  });

  it('says there is no data yet rather than reporting zeros', async () => {
    snapshot = null;
    for (const path of ['/api/v1/summary', '/api/v1/transactions']) {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('NO_DATA');
    }
  });
});

describe('GET /api/v1/history', () => {
  const row = (day: string, netWorth: number, change: Record<string, unknown> = {}) => ({
    observationDate: new Date(`${day}T00:00:00.000Z`), reportingCurrency: 'USD', netWorth,
    status: 'current', asOf: new Date('2026-12-01T09:00:00.000Z'),
    totalCash: 1, totalInvestments: 2, totalDebt: 3, homeValue: null, ...change,
  });
  const points = async () => (await get('/api/v1/history?from=2026-12-01&to=2026-12-02')).body.points;

  it('returns the recorded days oldest first, for the range asked', async () => {
    prisma.financialSummaryHistory.findMany.mockResolvedValue([row('2026-12-02', 200), row('2026-12-01', 100)]);
    const response = await get('/api/v1/history?from=2026-12-01&to=2026-12-02');
    const rest = {
      currency: 'USD', status: 'current', oldestSourceAsOf: '2026-12-01T09:00:00.000Z',
      netWorthLeavesOut: [], cash: 1, investments: 2, debt: 3, homeValue: null, warnings: [],
    };
    expect(response.body).toEqual({
      from: '2026-12-01',
      to: '2026-12-02',
      points: [
        { date: '2026-12-01', netWorth: 100, ...rest },
        { date: '2026-12-02', netWorth: 200, ...rest },
      ],
    });
    expect(prisma.financialSummaryHistory.findMany.mock.calls[0][0].where).toMatchObject({
      userId: 'user-1',
      observationKind: 'daily',
      observationDate: { gte: new Date('2026-12-01T00:00:00.000Z'), lte: new Date('2026-12-02T00:00:00.000Z') },
    });
  });

  it('marks a day recorded while a source was down, so a missing account does not read as a loss', async () => {
    prisma.financialSummaryHistory.findMany.mockResolvedValue([
      row('2026-12-02', -2, { status: 'partial', totalInvestments: 0, asOf: null, accountValues: { 'chk-1': { value: 1 }, 'card-1': { value: 3 } } }),
      row('2026-12-01', 0),
    ]);
    const [before, during] = await points();
    expect(before).toMatchObject({ investments: 2, warnings: [] });
    expect(during).toMatchObject({
      status: 'partial', oldestSourceAsOf: null, investments: null, netWorthLeavesOut: ['investments'],
      warnings: [{ code: 'partial', message: expect.stringContaining('unavailable') }],
    });
  });

  it('reports a zero only on a day an account of that kind recorded one', async () => {
    prisma.financialSummaryHistory.findMany.mockResolvedValue([
      row('2026-12-02', 1, { totalInvestments: 0, totalDebt: 0, accountValues: { 'chk-1': { value: 1 }, 'card-1': { value: 0 } } }),
      // Before per-account values were recorded there is nothing to say what a zero was.
      row('2026-12-01', 1, { status: null, totalInvestments: 0, totalDebt: 0, accountValues: null }),
    ]);
    const [older, newer] = await points();
    expect(newer).toMatchObject({ cash: 1, investments: null, debt: 0 });
    expect(older).toMatchObject({ status: null, cash: 1, investments: null, debt: null });
  });

  it('keeps net worth on a day with a known home value and no account balances', async () => {
    prisma.financialSummaryHistory.findMany.mockResolvedValue([
      row('2026-12-02', 300000, { homeValue: 300000, totalCash: 0, totalInvestments: 0, totalDebt: 0, accountValues: null }),
    ]);
    expect(await points()).toEqual([expect.objectContaining({
      homeValue: 300000, netWorth: 300000, netWorthLeavesOut: ['cash', 'investments', 'debt'],
    })]);
  });

  it.each(['from=yesterday', 'to=2026-02-30', 'from=2026-12-02&to=2026-12-01', 'from=2026-01-01&from=2026-01-02'])(
    'rejects %s', async query => {
      expect((await get(`/api/v1/history?${query}`)).status).toBe(400);
    });
});

describe('GET /api/v1/transactions', () => {
  const pfc = (primary: string, detailed: string) => ({ personal_finance_category: { primary, detailed } });

  it('signs every amount the same way: money in is positive, money out is negative', async () => {
    snapshot.transactions = [
      // Ingestion stores a card purchase as a positive `amount` and a bank one as negative.
      { transaction_id: 'card-buy', account_id: 'card-1', date: '2026-12-19', name: 'Shop', amount: 40, source_amount: 40, ...pfc('GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER') },
      { transaction_id: 'bank-buy', account_id: 'chk-1', date: '2026-12-18', name: 'Grocer', amount: -60, source_amount: 60, ...pfc('FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES') },
      { transaction_id: 'pay', account_id: 'chk-1', date: '2026-12-17', name: 'Payroll', amount: 900, source_amount: -900, ...pfc('INCOME', 'INCOME_WAGES') },
      // One card payment, seen from both accounts. Both legs are typed transfer_out.
      { transaction_id: 'pay-out', account_id: 'chk-1', date: '2026-12-16', name: 'Card payment', amount: -100, source_amount: 100, ...pfc('LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') },
      { transaction_id: 'pay-in', account_id: 'card-1', date: '2026-12-15', name: 'Payment received', amount: -100, source_amount: -100, ...pfc('LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') },
      // SnapTrade signs by the effect on cash, the opposite of Plaid.
      { transaction_id: 'deposit', account_id: 'snaptrade-b1', source: 'snaptrade', type: 'CONTRIBUTION', date: '2026-12-14', name: 'Contribution', amount: 250 },
      { transaction_id: 'trade', account_id: 'snaptrade-b1', source: 'snaptrade', type: 'BUY', date: '2026-12-13', name: 'Bought VTI', amount: -200 },
      { transaction_id: 'store-credit', account_id: 'card-1', date: '2026-12-12', name: 'Refund', amount: 20, source_amount: -20, ...pfc('GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER') },
      { transaction_id: 'reversed-pay', account_id: 'chk-1', date: '2026-12-11', name: 'Reversed payroll', amount: 100, source_amount: 100, ...pfc('INCOME', 'INCOME_WAGES') },
    ];
    const response = await get('/api/v1/transactions');
    expect(response.body.transactions.map((row: any) => [row.id, row.amount])).toEqual([
      ['card-buy', -40], ['bank-buy', -60], ['pay', 900], ['pay-out', -100], ['pay-in', 100], ['deposit', 250], ['trade', -200],
      ['store-credit', 20], ['reversed-pay', -100],
    ]);
  });

  it('takes the direction from the type when the provider sign was never stored, and leaves transfers unknown', async () => {
    const old = (id: string, date: string, amount: number, category: object, account_id = 'chk-1') =>
      ({ transaction_id: id, account_id, date, name: id, amount, source_amount: amount, source_sign_unknown: true, ...category });
    snapshot.transactions = [
      old('bank-buy', '2026-07-05', -60, pfc('FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES')),
      old('pay', '2026-07-04', 900, pfc('INCOME', 'INCOME_WAGES')),
      old('card-buy', '2026-07-03', 40, pfc('FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES'), 'card-1'),
      old('card-pay', '2026-07-02', -100, pfc('LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'), 'card-1'),
      old('mystery', '2026-07-01', -5, {}),
    ];
    const response = await get('/api/v1/transactions');
    expect(response.body.transactions.map((row: any) => [row.id, row.amount])).toEqual([
      ['bank-buy', -60], ['pay', 900], ['card-buy', -40], ['card-pay', null], ['mystery', null],
    ]);
  });

  it('returns the newest first, up to the limit, and says when there are more', async () => {
    const input = ['2026-12-01', '2026-12-03', '2026-12-02', '2026-12-04'].map(date => ({
      transaction_id: `t-${date}`, account_id: 'chk-1', date, name: 'Grocer', amount: -5, source_amount: 5,
      pending: date === '2026-12-04', iso_currency_code: 'USD', ...pfc('FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES'),
    }));
    const { windowedTransactions, transactionsSummary } = buildTransactionSummary(input, new Date('2026-01-01'), snapshot.computedAt);
    snapshot.transactions = windowedTransactions;
    snapshot.transactionsSummary = transactionsSummary;
    const response = await get('/api/v1/transactions?limit=2');
    expect(response.body.hasMore).toBe(true);
    expect(response.body.coverageStartDate).toBe('2026-12-01');
    expect(response.body.transactions.map((row: any) => row.date)).toEqual(['2026-12-03', '2026-12-02']);
    expect(response.body.transactions[0]).toEqual({
      id: 't-2026-12-03', date: '2026-12-03', description: 'Grocer', merchant: null, amount: -5, currency: 'USD',
      type: 'expense', category: 'Groceries', pending: false, accountId: 'chk-1', accountName: 'Everyday checking',
    });

    const ranged = await get('/api/v1/transactions?from=2026-12-02&to=2026-12-02');
    expect(ranged.body).toMatchObject({ hasMore: false, transactions: [{ id: 't-2026-12-02' }] });
  });

  it('excludes pending rows even from an older snapshot', async () => {
    snapshot.transactions = [true, 'true'].map((pending, index) => ({
      transaction_id: `pending-${index}`, account_id: 'chk-1', date: '2026-12-19', pending,
    }));
    expect((await get('/api/v1/transactions')).body).toMatchObject({ transactions: [], hasMore: false });
  });

  it('reports incomplete source coverage and the actual observation time independently of pagination', async () => {
    snapshot.status = 'partial';
    snapshot.transactionsSummary = { coverageStartDate: '2026-12-01' };
    const response = await get('/api/v1/transactions?from=2026-10-01&to=2026-10-31');
    expect(response.body).toMatchObject({
      status: 'partial', oldestSourceAsOf: '2026-12-20T12:00:00.000Z',
      computedAt: '2026-12-20T18:00:00.000Z', coverageStartDate: '2026-12-01',
      transactions: [], hasMore: false,
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'partial' }), expect.objectContaining({ code: 'before-coverage' }),
      ]),
    });
  });

  it('does not substitute fetch time or an invented history date when coverage is unknown', async () => {
    snapshot.status = 'unavailable';
    snapshot.asOf = null;
    snapshot.transactionsSummary = { coverageStartDate: null };
    const response = await get('/api/v1/transactions?to=2026-12-31');
    expect(response.body).toMatchObject({
      status: 'unavailable', oldestSourceAsOf: null, coverageStartDate: null,
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'unavailable' }), expect.objectContaining({ code: 'coverage-unknown' }),
        expect.objectContaining({ code: 'after-snapshot' }),
      ]),
    });
  });

  it('returns a missing amount as unknown even when the row is classified', async () => {
    snapshot.transactions = [{ transaction_id: 'missing', account_id: 'chk-1', date: '2026-12-01', amount: null, ...pfc('FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES') }];
    expect((await get('/api/v1/transactions')).body.transactions[0].amount).toBeNull();
  });

  it('reports what it could not classify as unknown, and still signs it', async () => {
    snapshot.transactions = [{ transaction_id: 'x', account_id: 'chk-1', date: '2026-12-01', name: 'Mystery', amount: -5, source_amount: 5 }];
    const response = await get('/api/v1/transactions');
    expect(response.body.transactions[0]).toMatchObject({ amount: -5, type: null, category: null });
  });

  it.each(['0', '501', '-1', '1.5', 'all'])('rejects a limit of %s', async limit => {
    expect((await get(`/api/v1/transactions?limit=${limit}`)).status).toBe(400);
  });
});
