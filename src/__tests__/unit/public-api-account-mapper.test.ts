import { classifyAccount } from '../../services/account-classifier';
import { normalizeAssetType } from '../../services/asset-class';
import { buildCanonicalInvestmentPortfolio } from '../../services/canonical-financial-snapshot';
import {
  mapPublicAccount,
  publicAccountKind,
  mapPublicHoldings,
  mapPublicTreasuryBillsHolding,
  publicAccountBalance,
  publicAccountLabel,
  publicAccountSubtype,
} from '../../services/public-api/account-mapper';
import type { PublicPortfolio } from '../../services/public-api/client';

const OBSERVED_AT = '2026-08-22T18:00:00.000Z';

function portfolio(overrides: Partial<PublicPortfolio> = {}): PublicPortfolio {
  return {
    accountId: 'abc',
    accountType: 'TREASURY',
    totalAccountValue: 227261.16,
    cash: 0,
    positions: [],
    ...overrides,
  };
}

describe('mapping Public accounts', () => {
  // SnapTrade surfaced these as "High_yield Account" and "Bond_account Account",
  // visibly derived from an enum. The direct feed should not inherit that.
  it.each([
    ['TREASURY', 'Treasury Account', 'treasury'],
    ['HIGH_YIELD', 'High Yield Cash Account', 'cash management'],
    ['BOND_ACCOUNT', 'Bond Account', 'bond'],
    ['BROKERAGE', 'Brokerage Account', 'brokerage'],
    ['ROTH_IRA', 'Roth IRA', 'roth'],
  ])('names and types %s as %s', (type, label, subtype) => {
    expect(publicAccountLabel(type)).toBe(label);
    expect(publicAccountSubtype(type)).toBe(subtype);
  });

  // `classifyAccount` tests `type === 'investment'` before it looks at cash
  // subtypes, so an investment-typed High Yield account never reaches the cash
  // branch and its balance lands in investments rather than totalCash.
  it('types High Yield Cash as a depository account so it counts as cash', () => {
    expect(publicAccountKind('HIGH_YIELD')).toBe('depository');

    const account = mapPublicAccount(portfolio({ accountType: 'HIGH_YIELD' }), OBSERVED_AT);
    const classified = classifyAccount(account as any);

    expect(classified.isCash).toBe(true);
    expect(classified.isInvestment).toBe(false);
    expect(classified.category).toBe('cash');
  });

  // Yield products, but the assets behind them are securities.
  it.each(['TREASURY', 'BOND_ACCOUNT', 'BROKERAGE'])('keeps %s an investment account', type => {
    expect(publicAccountKind(type)).toBe('investment');

    const classified = classifyAccount(mapPublicAccount(portfolio({ accountType: type }), OBSERVED_AT) as any);
    expect(classified.isInvestment).toBe(true);
  });

  it('falls back for an account type Public adds later', () => {
    expect(publicAccountLabel('SOMETHING_NEW')).toBe('Public Account');
    expect(publicAccountSubtype('SOMETHING_NEW')).toBe('brokerage');
  });

  // The whole point: these accounts hold value as a balance, not as itemized
  // positions, so summing positions would report them as zero.
  it('takes the reported total even when there are no positions', () => {
    expect(publicAccountBalance(portfolio({ positions: [] }))).toBe(227261.16);
  });

  it('derives a total from positions and cash when none is reported', () => {
    const value = publicAccountBalance(portfolio({
      totalAccountValue: null,
      cash: 500,
      positions: [{ symbol: 'X', name: 'X', instrumentType: 'EQUITY', quantity: 1, currentValue: 1500, lastPrice: 1500 }],
    }));
    expect(value).toBe(2000);
  });

  // Zero from an empty payload means "nothing was reported", and must stay null
  // so the snapshot marks it unavailable rather than publishing a confident zero.
  it('reports null when nothing at all was reported', () => {
    expect(publicAccountBalance(portfolio({ totalAccountValue: null, cash: null, positions: [] }))).toBeNull();
  });

  it('maps to the shared account shape with Public as the institution', () => {
    const account = mapPublicAccount(portfolio(), OBSERVED_AT);

    expect(account).toMatchObject({
      account_id: 'public-abc',
      id: 'public-abc',
      name: 'Treasury Account',
      type: 'investment',
      subtype: 'treasury',
      institution: 'Public',
      source: 'public',
      persistentAccountId: 'public-abc',
      snapshotTimestamp: OBSERVED_AT,
      lastSyncedAt: OBSERVED_AT,
    });
    expect(account.balance.current).toBe(227261.16);
  });

  it('leaves available unset rather than null when there is no balance', () => {
    const account = mapPublicAccount(
      portfolio({ totalAccountValue: null, cash: null, positions: [] }),
      OBSERVED_AT,
    );

    expect(account.balance.current).toBeNull();
    expect('available' in account.balance).toBe(false);
  });

  it('namespaces holdings so a symbol cannot collide with another provider', () => {
    const holdings = mapPublicHoldings(
      portfolio({
        positions: [{ symbol: 'AAPL', name: 'Apple', instrumentType: 'EQUITY', quantity: 3, currentValue: 600, lastPrice: 200 }],
      }),
      OBSERVED_AT,
    );

    expect(holdings).toEqual([{
      id: 'public-abc|public-AAPL',
      account_id: 'public-abc',
      security_id: 'public-AAPL',
      institution_value: 600,
      institution_price: 200,
      institution_price_as_of: OBSERVED_AT,
      cost_basis: null,
      quantity: 3,
      iso_currency_code: 'USD',
      security_name: 'Apple',
      security_type: 'EQUITY',
      ticker_symbol: 'AAPL',
    }]);
  });

  // Tax lots, the only read Public serves for Treasury and Bond accounts, carry
  // no instrument type. Every Treasury used to arrive untyped and be counted as
  // Unrecognized holdings; the account's product says what they are.
  describe('positions read without an instrument type', () => {
    const untyped = (symbol: string, currentValue: number) => ({
      symbol, name: `UST ${symbol}`, instrumentType: null, quantity: 1000, currentValue, lastPrice: currentValue / 1000,
    });

    it.each([
      ['TREASURY', 'TREASURY'],
      ['BOND_ACCOUNT', 'BOND'],
    ])('types a %s position as %s', (accountType, expected) => {
      const holdings = mapPublicHoldings(
        portfolio({ accountType, positions: [untyped('91282CAB7', 10000)] }),
        OBSERVED_AT,
      );

      expect(holdings[0].security_type).toBe(expected);
      expect(normalizeAssetType(holdings[0].security_type)).toBe('Fixed Income');
    });

    it("keeps the position's own type when it has one", () => {
      const holdings = mapPublicHoldings(
        portfolio({
          accountType: 'TREASURY',
          positions: [{ ...untyped('X', 100), instrumentType: 'EQUITY' }],
        }),
        OBSERVED_AT,
      );

      expect(holdings[0].security_type).toBe('EQUITY');
    });

    it.each(['BROKERAGE', 'ROTH_IRA', 'TRADITIONAL_IRA', null])(
      'leaves an untyped position in a %s account untyped',
      accountType => {
        const holdings = mapPublicHoldings(
          portfolio({ accountType, positions: [untyped('X', 100)] }),
          OBSERVED_AT,
        );

        expect(holdings[0].security_type).toBeUndefined();
      },
    );

    it('counts a tax-lot Treasury account entirely as fixed income', () => {
      const treasury = portfolio({
        accountType: 'TREASURY',
        totalAccountValue: 10000 + 5000 + 2500,
        cash: null,
        valuedFromTaxLots: true,
        positions: [untyped('91282CAB7', 10000), untyped('91282CAC5', 5000), untyped('912810AB4', 2500)],
      });

      const result = buildCanonicalInvestmentPortfolio(
        mapPublicHoldings(treasury, OBSERVED_AT),
        [],
        [mapPublicAccount(treasury, OBSERVED_AT)],
      );

      expect(result.assetAllocation).toEqual([
        { type: 'Fixed Income', value: 10000 + 5000 + 2500, percentage: 100 },
      ]);
    });
  });

  it('skips a position with neither a symbol nor a name', () => {
    const holdings = mapPublicHoldings(
      portfolio({
        positions: [{ symbol: null, name: null, instrumentType: null, quantity: 1, currentValue: 5, lastPrice: 5 }],
      }),
      OBSERVED_AT,
    );

    expect(holdings).toEqual([]);
  });
});

// Public's Treasury bills are held at Jiko Securities. `portfolio/v2` counts them
// in the account total and names them only in its equity breakdown, so without
// this they were the unexplained remainder shown as Not itemized.
describe('Public Treasury bills balance', () => {
  const etf = { symbol: 'VTI', name: 'Total Market ETF', instrumentType: 'EQUITY', quantity: 20, currentValue: 6_000, lastPrice: 300 };
  const brokerage = (overrides: Partial<PublicPortfolio> = {}) => portfolio({
    accountId: 'brk',
    accountType: 'BROKERAGE',
    totalAccountValue: 10_000,
    cash: 0,
    positions: [etf],
    equity: [{ type: 'STOCK', value: 6_000 }, { type: 'JIKO_ACCOUNT', value: 4_000 }],
    ...overrides,
  });

  it('lists the bills as a Treasury holding', () => {
    expect(mapPublicTreasuryBillsHolding(brokerage(), OBSERVED_AT)).toEqual([{
      id: 'public-brk|public-JIKO_ACCOUNT',
      account_id: 'public-brk',
      security_id: 'public-JIKO_ACCOUNT',
      institution_value: 4_000,
      institution_price: null,
      institution_price_as_of: OBSERVED_AT,
      cost_basis: null,
      quantity: null,
      iso_currency_code: 'USD',
      security_name: 'Treasury Bills',
      security_type: 'TREASURY',
    }]);
  });

  it.each<[string, Partial<PublicPortfolio>]>([
    ['there is no JIKO_ACCOUNT line', { equity: [{ type: 'STOCK', value: 6_000 }] }],
    ['the line has no value', { equity: [{ type: 'JIKO_ACCOUNT', value: null }] }],
    ['the line is zero', { equity: [{ type: 'JIKO_ACCOUNT', value: 0 }] }],
    ['the read had no breakdown', { equity: undefined }],
    ['there is no reported total', { totalAccountValue: null }],
    // Public listing the bills as a position too, or counting them in `cash`,
    // leaves no room for them: adding them would count them twice.
    ['the positions already explain the total', {
      positions: [etf, { symbol: '912797AA5', name: 'T-Bill', instrumentType: 'TREASURY', quantity: 4_000, currentValue: 4_000, lastPrice: 1 }],
    }],
    ['cash already explains the total', { cash: 4_000 }],
    // Positions 6,000 + bills 4,000 + cash -500 = the 9,500 Public reports.
    // Treating the debit as spare room would emit the full 4,000 and the
    // portfolio would keep 10,000, five hundred above the account.
    ['negative cash leaves no room for the bills above the positions', {
      totalAccountValue: 9_500,
      cash: -500,
    }],
  ])('adds nothing when %s', (_case, overrides) => {
    expect(mapPublicTreasuryBillsHolding(brokerage(overrides), OBSERVED_AT)).toEqual([]);
  });

  it('keeps the reported total when a cash debit shares the account with the bills', () => {
    const account = brokerage({ totalAccountValue: 9_500, cash: -500 });
    const result = buildCanonicalInvestmentPortfolio(
      [...mapPublicHoldings(account, OBSERVED_AT), ...mapPublicTreasuryBillsHolding(account, OBSERVED_AT)],
      [],
      [mapPublicAccount(account, OBSERVED_AT)],
    );

    expect(result.totalValue).toBe(9_500);
  });

  it('counts the bills as fixed income and leaves nothing unitemized', () => {
    const account = brokerage();
    const result = buildCanonicalInvestmentPortfolio(
      [...mapPublicHoldings(account, OBSERVED_AT), ...mapPublicTreasuryBillsHolding(account, OBSERVED_AT)],
      [],
      [mapPublicAccount(account, OBSERVED_AT)],
    );

    expect(result.assetAllocation).toEqual([
      { type: 'Equity', value: 6_000, percentage: 60 },
      { type: 'Fixed Income', value: 4_000, percentage: 40 },
    ]);
    expect(result.totalValue).toBe(10_000);
  });
});
