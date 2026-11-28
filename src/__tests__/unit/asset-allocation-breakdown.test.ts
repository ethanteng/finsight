import { describe, expect, it } from '@jest/globals';
import {
  buildAssetAllocationBreakdown,
  buildCanonicalInvestmentPortfolio,
} from '../../services/canonical-financial-snapshot';
import {
  buildFinancesAccountDetails,
  buildSnapshotAllocationBreakdown,
} from '../../services/finances-overview-service';

const holdings = [
  { id: 'vti-ira', account_id: 'ira', security_id: 'vti', institution_value: 30_000, quantity: 100, iso_currency_code: 'USD' },
  { id: 'vti-brokerage', account_id: 'snaptrade-brk', security_id: 'vti', institution_value: 45_000, quantity: 150, iso_currency_code: 'USD' },
  { id: 'tdf-ira', account_id: 'ira', security_id: 'tdf', institution_value: 20_000, quantity: 400, iso_currency_code: 'USD' },
  { id: 'mystery', account_id: 'snaptrade-brk', security_id: 'xyz', institution_value: 5_000, quantity: 10, iso_currency_code: 'USD' },
  // Excluded from the totals, so it must not appear among any bucket's members.
  { id: 'eur', account_id: 'ira', security_id: 'vti', institution_value: 999, iso_currency_code: 'EUR' },
];

const securities = [
  { security_id: 'vti', type: 'etf', name: 'Vanguard Total Stock Market ETF', ticker_symbol: 'VTI' },
  { security_id: 'tdf', type: 'mutual fund', name: 'Vanguard Target Retirement 2050 Fund', ticker_symbol: 'VFIFX' },
  { security_id: 'xyz', type: 'Security type is not defined', name: null, ticker_symbol: 'XYZ' },
];

const accounts = [
  {
    account_id: 'ira',
    name: 'Rollover IRA',
    institution: 'Vanguard',
    source: 'plaid',
    type: 'investment',
    subtype: 'ira',
    balance: { current: 50_000, iso_currency_code: 'USD' },
  },
  {
    // SnapTrade feeds sometimes drop the prefix on one side; the holdings above
    // carry it and the account does not.
    account_id: 'brk',
    name: 'Individual',
    institution: 'Fidelity',
    source: 'snaptrade',
    type: 'investment',
    subtype: 'brokerage',
    balance: { current: 50_000, iso_currency_code: 'USD' },
  },
  {
    account_id: '401k',
    name: 'Employer 401(k)',
    source: 'plaid',
    type: 'investment',
    subtype: '401k',
    balance: { current: 12_000, iso_currency_code: 'USD' },
  },
  {
    id: 'manual-abc',
    name: 'Angel investments',
    source: 'manual',
    type: 'investment',
    balance: { current: 8_000, iso_currency_code: 'USD' },
  },
  {
    account_id: 'checking',
    name: 'Checking',
    source: 'plaid',
    type: 'depository',
    subtype: 'checking',
    balance: { current: 3_000, iso_currency_code: 'USD' },
  },
];

describe('asset allocation breakdown', () => {
  it('lists, for every bucket, members that add up to the figure the allocation shows', () => {
    const portfolio = buildCanonicalInvestmentPortfolio(holdings, securities, accounts, 'USD');
    const breakdown = buildAssetAllocationBreakdown(holdings, securities, accounts, 'USD');

    expect(breakdown.map(entry => entry.type).sort())
      .toEqual(portfolio.assetAllocation.map(entry => entry.type).sort());
    for (const allocation of portfolio.assetAllocation) {
      const entry = breakdown.find(candidate => candidate.type === allocation.type)!;
      expect(entry.value).toBe(allocation.value);
      expect(entry.members.reduce((sum, member) => sum + member.value, 0)).toBe(allocation.value);
    }
  });

  it('names what each member is and where it sits', () => {
    const breakdown = buildAssetAllocationBreakdown(holdings, securities, accounts, 'USD');
    const byType = new Map(breakdown.map(entry => [entry.type, entry.members]));

    expect(byType.get('ETF')).toEqual([
      expect.objectContaining({ kind: 'holding', name: 'Vanguard Total Stock Market ETF', ticker: 'VTI', accountName: 'Individual', quantity: 150, value: 45_000 }),
      expect.objectContaining({ kind: 'holding', name: 'Vanguard Total Stock Market ETF', ticker: 'VTI', accountName: 'Rollover IRA', quantity: 100, value: 30_000 }),
    ]);
    // Recognized from its name, though the provider called it a mutual fund.
    expect(byType.get('Target Date Fund')).toEqual([
      expect.objectContaining({ kind: 'holding', ticker: 'VFIFX', value: 20_000 }),
    ]);
    expect(byType.get('Unrecognized holdings')).toEqual([
      expect.objectContaining({ kind: 'holding', name: null, ticker: 'XYZ', value: 5_000 }),
    ]);
    // The 401(k) itemized nothing. The brokerage's positions add up to the
    // balance it reports, so it contributes no remainder.
    expect(byType.get('Not itemized')).toEqual([
      expect.objectContaining({ kind: 'not-itemized', name: 'Employer 401(k)', value: 12_000, reportedBalance: 12_000, holdingsValue: 0 }),
    ]);
    expect(byType.get('Manual Investments')).toEqual([
      expect.objectContaining({ kind: 'manual-account', name: 'Angel investments', value: 8_000 }),
    ]);
  });

  it('records the unitemized remainder of an account that itemized only part of its balance', () => {
    const breakdown = buildAssetAllocationBreakdown(
      [{ id: 'fund', account_id: 'plan', security_id: 'fund', institution_value: 800, iso_currency_code: 'USD' }],
      [{ security_id: 'fund', type: 'mutual fund', name: 'Stable Value' }],
      [{ account_id: 'plan', name: '401(k)', source: 'plaid', type: 'investment', subtype: '401k', balance: { current: 1_000, iso_currency_code: 'USD' } }],
      'USD'
    );

    expect(breakdown.find(entry => entry.type === 'Not itemized')!.members).toEqual([
      expect.objectContaining({ kind: 'not-itemized', name: '401(k)', reportedBalance: 1_000, holdingsValue: 800, value: 200 }),
    ]);
  });

  it('serves the breakdown with live account names and the institution where the name lacks it', () => {
    const breakdown = buildSnapshotAllocationBreakdown(
      { accounts, holdings, securities, reportingCurrency: 'USD' },
      new Map([['ira', 'Retirement']])
    );
    const etf = breakdown.find(entry => entry.type === 'ETF')!.members;

    expect(etf.map(member => member.accountName)).toEqual(['Individual (Fidelity)', 'Retirement (Vanguard)']);
  });

  it('labels a holding with the account whose id matches exactly when a SnapTrade id shares the suffix', () => {
    const breakdown = buildAssetAllocationBreakdown(
      [
        { id: 'plaid-h', account_id: 'abc', security_id: 'sec-a', institution_value: 100_000, quantity: 1, iso_currency_code: 'USD' },
        { id: 'snap-h', account_id: 'snaptrade-abc', security_id: 'sec-b', institution_value: 50_000, quantity: 2, iso_currency_code: 'USD' },
      ],
      [
        { security_id: 'sec-a', type: 'equity', name: 'Plaid Co', ticker_symbol: 'PLC' },
        { security_id: 'sec-b', type: 'etf', name: 'Snap Co', ticker_symbol: 'SNP' },
      ],
      [
        // Listed first, so a first prefix match would steal the Plaid holding.
        { account_id: 'snaptrade-abc', name: 'Brokerage', source: 'snaptrade', type: 'investment', subtype: 'brokerage', balance: { current: 50_000, iso_currency_code: 'USD' } },
        { account_id: 'abc', name: 'Workplace 401(k)', source: 'plaid', type: 'investment', subtype: '401k', balance: { current: 200_000, iso_currency_code: 'USD' } },
      ],
      'USD'
    );

    const names = new Map(
      breakdown.flatMap(entry => entry.members)
        .filter(member => member.kind === 'holding')
        .map(member => [member.ticker, member.accountName])
    );
    expect(names.get('PLC')).toBe('Workplace 401(k)');
    expect(names.get('SNP')).toBe('Brokerage');
  });

  it('still names a SnapTrade holding when only the account id carries the prefix', () => {
    const breakdown = buildAssetAllocationBreakdown(
      [{ id: 'h', account_id: 'abc', security_id: 'sec', institution_value: 40_000, iso_currency_code: 'USD' }],
      [{ security_id: 'sec', type: 'equity', ticker_symbol: 'ABC' }],
      [{ account_id: 'snaptrade-abc', name: 'Brokerage', source: 'snaptrade', type: 'investment', subtype: 'brokerage', balance: { current: 55_000, iso_currency_code: 'USD' } }],
      'USD'
    );

    expect(breakdown.flatMap(entry => entry.members).find(member => member.kind === 'holding')?.accountName)
      .toBe('Brokerage');
  });

  it('gives an account detail view the breakdown of that account alone', () => {
    const details = buildFinancesAccountDetails(
      {
        computedAt: '2026-11-28T12:00:00.000Z',
        financialOverview: {},
        investmentPortfolio: {},
        reportingCurrency: 'USD',
        accounts,
        holdings,
        securities,
      },
      'ira'
    )!;

    expect(details.allocationBreakdown.map(entry => [entry.type, entry.value])).toEqual(
      details.portfolio.assetAllocation
        .map(entry => [entry.type, entry.value])
        .sort((a, b) => (b[1] as number) - (a[1] as number))
    );
    expect(details.allocationBreakdown.flatMap(entry => entry.members).every(
      member => member.kind !== 'holding' || member.accountName === 'Rollover IRA (Vanguard)'
    )).toBe(true);
  });

  it('names an account detail with the live name rather than the one stored on the snapshot', () => {
    const details = buildFinancesAccountDetails(
      {
        computedAt: '2026-11-28T12:00:00.000Z',
        financialOverview: {},
        investmentPortfolio: {},
        reportingCurrency: 'USD',
        accounts,
        holdings,
        securities,
      },
      'ira',
      new Map([['ira', 'Retirement']])
    )!;

    expect(details.allocationBreakdown.flatMap(entry => entry.members).every(
      member => member.kind !== 'holding' || member.accountName === 'Retirement (Vanguard)'
    )).toBe(true);
  });
});
