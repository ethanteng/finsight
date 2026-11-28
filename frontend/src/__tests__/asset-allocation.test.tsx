import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import InvestmentPortfolio from '@/components/InvestmentPortfolio';
import { normalizeAssetType } from '@/lib/asset-class';

jest.mock('recharts', () => ({
  BarChart: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  ResponsiveContainer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

describe('normalizeAssetType (frontend)', () => {
  it('maps provider spellings of one asset class to a single label', () => {
    expect(normalizeAssetType('etf')).toBe('ETF');
    expect(normalizeAssetType('ETF')).toBe('ETF');
    expect(normalizeAssetType('mutual fund')).toBe('Mutual Fund');
    expect(normalizeAssetType('Mutual Fund')).toBe('Mutual Fund');
    expect(normalizeAssetType('Common Stock')).toBe('Equity');
    expect(normalizeAssetType('Security type is not defined')).toBe('Unrecognized holdings');
    expect(normalizeAssetType(undefined)).toBe('Unrecognized holdings');
  });
});

describe('InvestmentPortfolio asset allocation', () => {
  it('shows one row per asset class even when the API sends mixed casing', () => {
    render(
      <InvestmentPortfolio
        portfolio={{
          totalValue: 1000,
          assetAllocation: [
            { type: 'etf', value: 400, percentage: 40 },
            { type: 'ETF', value: 200, percentage: 20 },
            { type: 'mutual fund', value: 300, percentage: 30 },
            { type: 'Mutual Fund', value: 100, percentage: 10 },
          ],
          holdingCount: 4,
          securityCount: 4,
        }}
        holdings={[]}
        transactions={[]}
      />
    );

    expect(screen.getAllByText('ETF')).toHaveLength(1);
    expect(screen.getAllByText('Mutual Fund')).toHaveLength(1);
    expect(screen.getByText('$600.00')).toBeInTheDocument();
    expect(screen.getByText('60.0%')).toBeInTheDocument();
    expect(screen.getByText('$400.00')).toBeInTheDocument();
    expect(screen.getByText('40.0%')).toBeInTheDocument();
  });
});

describe('InvestmentPortfolio allocation drill-down', () => {
  const portfolio = {
    totalValue: 100_000,
    assetAllocation: [
      { type: 'ETF', value: 75_000, percentage: 75 },
      { type: 'Not itemized', value: 25_000, percentage: 25 },
    ],
    holdingCount: 2,
    securityCount: 1,
  };

  it('opens a category to list the holdings and balances that make it up', () => {
    render(
      <InvestmentPortfolio
        portfolio={portfolio}
        holdings={[]}
        transactions={[]}
        allocationBreakdown={[
          {
            type: 'ETF',
            value: 75_000,
            members: [
              { kind: 'holding', name: 'Vanguard Total Stock Market ETF', ticker: 'VTI', accountName: 'Rollover IRA', quantity: 100, value: 30_000 },
              { kind: 'holding', name: 'Vanguard Total Stock Market ETF', ticker: 'VTI', accountName: 'Individual', quantity: 150, value: 45_000 },
            ],
          },
          {
            type: 'Not itemized',
            value: 25_000,
            members: [
              { kind: 'not-itemized', name: 'Employer 401(k)', ticker: null, accountName: null, quantity: null, value: 20_000, reportedBalance: 20_000, holdingsValue: 0 },
              { kind: 'not-itemized', name: 'Brokerage', ticker: null, accountName: null, quantity: null, value: 5_000, reportedBalance: 30_000, holdingsValue: 25_000 },
            ],
          },
        ]}
      />
    );

    const etf = screen.getByRole('button', { name: /ETF/ });
    expect(etf).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('75.0% · 2 holdings')).toBeInTheDocument();
    expect(screen.queryByText('VTI · Qty: 150 · Individual')).not.toBeInTheDocument();

    fireEvent.click(etf);

    expect(etf).toHaveAttribute('aria-expanded', 'true');
    const rows = screen.getAllByRole('listitem');
    // Largest first, with the share of the category each one is.
    expect(rows[0]).toHaveTextContent('VTI · Qty: 150 · Individual');
    expect(rows[0]).toHaveTextContent('$45,000.00');
    expect(rows[0]).toHaveTextContent('60.0%');
    expect(rows[1]).toHaveTextContent('VTI · Qty: 100 · Rollover IRA');

    fireEvent.click(screen.getByRole('button', { name: /Not itemized/ }));
    expect(screen.getByText('Employer 401(k)')).toBeInTheDocument();
    expect(screen.getByText('Reports $20,000.00 with no positions listed')).toBeInTheDocument();
    // A partly itemized account: the line explains the remainder shown beside it.
    expect(screen.getByText('Of its $30,000.00 balance, $25,000.00 is in listed positions and the rest has none listed')).toBeInTheDocument();

    fireEvent.click(etf);
    expect(etf).toHaveAttribute('aria-expanded', 'false');
  });

  it('leaves a category closed when its members do not add up to the figure shown', () => {
    render(
      <InvestmentPortfolio
        portfolio={portfolio}
        holdings={[]}
        transactions={[]}
        allocationBreakdown={[
          {
            type: 'ETF',
            value: 70_000,
            members: [
              { kind: 'holding', name: 'Vanguard Total Stock Market ETF', ticker: 'VTI', accountName: null, quantity: 100, value: 70_000 },
            ],
          },
        ]}
      />
    );

    expect(screen.queryByRole('button', { name: /ETF/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Not itemized/ })).not.toBeInTheDocument();
    expect(screen.getByText('ETF')).toBeInTheDocument();
  });

  it('leaves out the account on each holding when every holding sits in one account', () => {
    render(
      <InvestmentPortfolio
        portfolio={{ ...portfolio, assetAllocation: [{ type: 'ETF', value: 75_000, percentage: 100 }] }}
        holdings={[]}
        transactions={[]}
        allocationBreakdown={[
          {
            type: 'ETF',
            value: 75_000,
            members: [
              { kind: 'holding', name: 'Vanguard Total Stock Market ETF', ticker: 'VTI', accountName: 'Individual', quantity: 150, value: 45_000 },
              { kind: 'holding', name: 'iShares Core S&P 500 ETF', ticker: 'IVV', accountName: 'Individual', quantity: 50, value: 30_000 },
            ],
          },
        ]}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /ETF/ }));
    expect(screen.getByText('VTI · Qty: 150')).toBeInTheDocument();
    expect(screen.getByText('IVV · Qty: 50')).toBeInTheDocument();
  });
});
