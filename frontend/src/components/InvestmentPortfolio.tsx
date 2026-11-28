'use client';

import React, { useState, useMemo } from 'react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { ChevronDown } from 'lucide-react';
import { normalizeAssetType } from '../lib/asset-class';
import { normalizeLabel } from '../lib/label-normalization';
import {
  breakdownByAllocationRow,
  type AssetAllocationBreakdownEntry,
  type AssetAllocationMember,
} from '../lib/asset-allocation-breakdown';

interface Security {
  id: string;
  name: string;
  ticker_symbol?: string;
  type: string;
  close_price?: number;
  close_price_as_of?: string;
  iso_currency_code: string;
}

interface Holding {
  id: string;
  account_id: string;
  security_id: string;
  institution_value: number | null;
  institution_price: number | null;
  institution_price_as_of: string;
  cost_basis: number | null;
  quantity: number | null;
  iso_currency_code: string;
  security_name?: string;
  security_type?: string;
  ticker_symbol?: string;
  name?: string;
  type?: string;
  value?: number;
  snapTradeData?: {
    open_pnl?: number;
    average_purchase_price?: number;
    account_name?: string;
    account_number?: string;
  };
}

interface InvestmentTransaction {
  id?: string;
  transaction_id?: string;
  account_id: string;
  security_id: string;
  amount: number;
  date: string;
  name?: string;
  security_name?: string;
  security_type?: string;
  ticker_symbol?: string;
  quantity: number;
  type: string;
  iso_currency_code: string;
  snapTradeData?: {
    activity_type?: string;
    description?: string;
    trade_date?: string;
    settlement_date?: string;
    fee?: number;
    account_name?: string;
    account_number?: string;
    institution?: string;
  };
}

interface PortfolioAnalysis {
  totalValue: number;
  assetAllocation: Array<{
    type: string;
    value: number;
    percentage: number;
  }>;
  holdingCount: number;
  securityCount: number;
}

interface ActivityAnalysis {
  totalTransactions: number;
  totalVolume: number;
  activityByType: Record<string, { count: number; totalAmount: number }>;
  averageTransactionSize: number;
}

interface Account {
  id: string;
  name: string;
  type: string;
  subtype: string;
}

interface InvestmentPortfolioProps {
  portfolio: {
    totalValue: number;
    assetAllocation: Array<{
      type: string;
      value: number;
      percentage: number;
    }>;
    holdingCount: number;
    securityCount: number;
  };
  holdings: Holding[];
  transactions: InvestmentTransaction[];
  /**
   * What each allocation bucket is made of. A row whose members add up to its
   * figure can be opened to list them; without one the row stays a summary.
   */
  allocationBreakdown?: AssetAllocationBreakdownEntry[] | null;
}

export default function InvestmentPortfolio({ portfolio, holdings, transactions, allocationBreakdown }: InvestmentPortfolioProps) {
  const [activeTab, setActiveTab] = useState<'overview' | 'holdings' | 'transactions'>('overview');
  const [expandedTypes, setExpandedTypes] = useState<ReadonlySet<string>>(() => new Set());

  const formatCurrency = (amount: number) => {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
    }).format(amount);
  };

  /**
   * One line of explanation for buckets whose names cannot carry their own
   * meaning. "Not itemized" and "Unrecognized holdings" describe opposite
   * problems -- value with no securities, and securities with no category --
   * and a reader cannot tell them apart from the labels alone. The self-evident
   * buckets (ETF, Equity) get nothing, so the list stays scannable.
   */
  const getAssetTypeNote = (type: string): string | null => {
    switch (type) {
      case 'Not itemized':
        return 'Balance your provider reports without position detail';
      case 'Unrecognized holdings':
        return 'Positions we hold but could not classify';
      case 'Target Date Fund':
        return 'Blended funds that shift from stocks to bonds over time';
      default:
        return null;
    }
  };

  const getAssetTypeIcon = (type: string) => {
    const typeLower = type.toLowerCase();
    if (typeLower.includes('target date')) return '🎯';
    if (typeLower.includes('not itemized')) return '🔒';
    if (typeLower.includes('unrecognized')) return '❓';
    if (typeLower.includes('equity') || typeLower.includes('stock')) return '📈';
    if (typeLower.includes('bond') || typeLower.includes('fixed')) return '📊';
    if (typeLower.includes('mutual') || typeLower.includes('fund')) return '🏦';
    if (typeLower.includes('etf')) return '📋';
    if (typeLower.includes('option')) return '⚡';
    if (typeLower.includes('crypto')) return '₿';
    return '💰';
  };

  const getAssetAllocationArray = () => {
    if (!portfolio?.assetAllocation) return [];

    // Defensive merge: if a producer still sends the same asset class under
    // different spellings ("etf" and "ETF"), show one row instead of two.
    const merged = new Map<string, { type: string; value: number; percentage: number }>();
    portfolio.assetAllocation.forEach(allocation => {
      const type = normalizeAssetType(allocation.type);
      const existing = merged.get(type);
      if (existing) {
        existing.value += allocation.value;
        existing.percentage += allocation.percentage;
      } else {
        merged.set(type, { type, value: allocation.value, percentage: allocation.percentage });
      }
    });

    return Array.from(merged.values()).sort((a, b) => b.value - a.value);
  };

  const allocationRows = getAssetAllocationArray();
  const membersByType = breakdownByAllocationRow(allocationRows, allocationBreakdown);

  // An account name on every holding says nothing when they all sit in one
  // account -- always so in a single account's own view.
  const holdingAccountNames = new Set<string>();
  membersByType.forEach(members => members.forEach(member => {
    if (member.kind === 'holding' && member.accountName) holdingAccountNames.add(member.accountName);
  }));
  const showHoldingAccounts = holdingAccountNames.size > 1;

  const toggleExpanded = (type: string) => {
    setExpandedTypes(previous => {
      const next = new Set(previous);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  };

  const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

  /** What the members of a bucket are, counted: positions for most, accounts for the balance-only buckets. */
  const memberCountLabel = (members: AssetAllocationMember[]): string => {
    const holdingCount = members.filter(member => member.kind === 'holding').length;
    const accountCount = members.length - holdingCount;
    return [
      holdingCount > 0 ? plural(holdingCount, 'holding', 'holdings') : null,
      accountCount > 0 ? plural(accountCount, 'account', 'accounts') : null,
    ].filter(Boolean).join(', ');
  };

  const memberHeading = (members: AssetAllocationMember[]): string => {
    const label = memberCountLabel(members);
    return label.charAt(0).toUpperCase() + label.slice(1);
  };

  const memberName = (member: AssetAllocationMember): string => {
    if (member.kind === 'holding') return member.name || member.ticker || 'Unnamed security';
    return member.name || 'Unnamed account';
  };

  const memberDetail = (member: AssetAllocationMember): string | null => {
    if (member.kind === 'manual-account') return 'Balance you entered';
    if (member.kind === 'not-itemized') {
      if (typeof member.reportedBalance === 'number' && typeof member.holdingsValue === 'number') {
        return member.holdingsValue > 0
          // The figure beside this line is the remainder, so say that it is.
          ? `Of its ${formatCurrency(member.reportedBalance)} balance, ${formatCurrency(member.holdingsValue)} is in listed positions and the rest has none listed`
          : `Reports ${formatCurrency(member.reportedBalance)} with no positions listed`;
      }
      return null;
    }
    const parts = [
      member.ticker && member.ticker !== member.name ? member.ticker : null,
      typeof member.quantity === 'number' ? `Qty: ${member.quantity.toLocaleString(undefined, { maximumFractionDigits: 4 })}` : null,
      showHoldingAccounts ? member.accountName : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' · ') : null;
  };

  // Bar chart data for holdings
  const holdingsBarData = useMemo(() => {
    if (!holdings || holdings.length === 0) return [];

    const knownValue = (holding: Holding): number | null => {
      if (typeof holding.institution_value === 'number' && Number.isFinite(holding.institution_value)) {
        return holding.institution_value;
      }
      return typeof holding.value === 'number' && Number.isFinite(holding.value)
        ? holding.value
        : null;
    };
    const totalValue = holdings.reduce((sum, holding) => sum + (knownValue(holding) ?? 0), 0);

    return holdings
      .map(holding => {
        const fullName = holding.security_name || holding.name || 'Unknown Security';
        // Use ticker if available, otherwise use first 10 chars of name as fallback
        const ticker = holding.ticker_symbol || fullName.substring(0, 10);
        const value = knownValue(holding);
        return {
          name: fullName,
          ticker: ticker,
          value,
          percentage: totalValue > 0 && value !== null ? (value / totalValue) * 100 : 0,
          quantity: holding.quantity,
          price: holding.institution_price,
          holding: holding
        };
      })
      .sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
  }, [holdings]);

  // A restrained tonal scale keeps dense holdings data aligned with the brand.
  const COLORS = [
    '#397052',
    '#477D5E',
    '#568A6B',
    '#659678',
    '#75A285',
    '#86AE92',
    '#98BAA0',
    '#AAC6AE',
    '#BCD2BD',
    '#CEDDCC',
  ];

  if (!portfolio) {
    return (
      <div className="bg-gray-800 rounded-lg p-6">
        <div className="text-gray-400 text-center py-4">
          No investment portfolio data available.
        </div>
      </div>
    );
  }

  return (
    <div className="bg-gray-800 rounded-lg p-6">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-xl font-semibold text-white">Investment Portfolio</h2>
      </div>

      {/* Portfolio Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
        <div className="rounded-xl border border-[#102319]/10 bg-[#f3f2e9] p-4">
          <div className="text-sm text-gray-400">Total Portfolio Value</div>
          <div className="text-2xl font-bold text-white">{formatCurrency(portfolio.totalValue)}</div>
        </div>
        <div className="rounded-xl border border-[#102319]/10 bg-[#f3f2e9] p-4">
          <div className="text-sm text-gray-400">Total Holdings</div>
          <div className="text-2xl font-bold text-white">{portfolio.holdingCount}</div>
        </div>
        <div className="rounded-xl border border-[#102319]/10 bg-[#f3f2e9] p-4">
          <div className="text-sm text-gray-400">Unique Securities</div>
          <div className="text-2xl font-bold text-white">{portfolio.securityCount}</div>
        </div>
        <div className="rounded-xl border border-[#102319]/10 bg-[#f3f2e9] p-4">
          <div className="text-sm text-gray-400">Recent Transactions</div>
          <div className="text-2xl font-bold text-white">
            {transactions?.length || 0}
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="mb-6 grid grid-cols-3 gap-1 rounded-xl border border-[#102319]/10 bg-[#f3f2e9] p-1">
        <button
          onClick={() => setActiveTab('overview')}
          className={`min-w-0 whitespace-normal rounded-md px-2 py-2.5 text-sm font-medium leading-tight transition-colors sm:px-4 ${
            activeTab === 'overview'
              ? 'bg-[#102319] text-white shadow-sm'
              : 'text-[#5e6b63] hover:bg-white/60 hover:text-[#102319]'
          }`}
        >
          Portfolio Overview
        </button>
        <button
          onClick={() => setActiveTab('holdings')}
          className={`min-w-0 whitespace-normal rounded-md px-2 py-2.5 text-sm font-medium leading-tight transition-colors sm:px-4 ${
            activeTab === 'holdings'
              ? 'bg-[#102319] text-white shadow-sm'
              : 'text-[#5e6b63] hover:bg-white/60 hover:text-[#102319]'
          }`}
        >
          Holdings
        </button>
        <button
          onClick={() => setActiveTab('transactions')}
          className={`min-w-0 whitespace-normal rounded-md px-2 py-2.5 text-sm font-medium leading-tight transition-colors sm:px-4 ${
            activeTab === 'transactions'
              ? 'bg-[#102319] text-white shadow-sm'
              : 'text-[#5e6b63] hover:bg-white/60 hover:text-[#102319]'
          }`}
        >
          Transactions
        </button>
      </div>

      {/* Tab Content */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          {/* Asset Allocation Chart */}
          <div>
            <h3 className="text-lg font-medium text-white mb-4">Asset Allocation</h3>
            <div className="space-y-3">
              {allocationRows.map((allocation) => {
                const members = membersByType.get(allocation.type);
                const expanded = Boolean(members) && expandedTypes.has(allocation.type);
                const panelId = `allocation-members-${allocation.type.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`;
                const summary = (
                  <>
                    <div className="text-2xl">{getAssetTypeIcon(allocation.type)}</div>
                    <div className="flex-1 min-w-0">
                      <div className="flex justify-between gap-3 text-sm">
                        <span className="text-white">{allocation.type}</span>
                        <span className="text-gray-400">{formatCurrency(allocation.value)}</span>
                      </div>
                      {getAssetTypeNote(allocation.type) && (
                        <div className="mt-0.5 text-xs text-gray-500">
                          {getAssetTypeNote(allocation.type)}
                        </div>
                      )}
                      <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[#dfe4da]">
                        <div
                          className="h-2 rounded-full bg-[#397052] transition-all duration-300"
                          style={{ width: `${allocation.percentage}%` }}
                        />
                      </div>
                      <div className="text-xs text-gray-500 mt-1">
                        {allocation.percentage.toFixed(1)}%
                        {members && ` · ${memberCountLabel(members)}`}
                      </div>
                    </div>
                  </>
                );
                return (
                  <div key={allocation.type} className="rounded-xl border border-[#102319]/10 bg-[#f8f7ef]">
                    {members ? (
                      <button
                        type="button"
                        onClick={() => toggleExpanded(allocation.type)}
                        aria-expanded={expanded}
                        aria-controls={panelId}
                        className="flex w-full items-center space-x-3 rounded-xl px-4 py-3 text-left transition-colors hover:bg-[#f1f0e5] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#397052]"
                      >
                        {summary}
                        <ChevronDown
                          aria-hidden="true"
                          className={`h-5 w-5 shrink-0 text-gray-500 transition-transform ${expanded ? 'rotate-180' : ''}`}
                        />
                      </button>
                    ) : (
                      <div className="flex items-center space-x-3 px-4 py-3">
                        {summary}
                        {/* Keeps this row's bar the width of the rows that have a chevron. */}
                        {membersByType.size > 0 && <span aria-hidden="true" className="h-5 w-5 shrink-0" />}
                      </div>
                    )}
                    {members && expanded && (
                      <div id={panelId} className="border-t border-[#102319]/10 px-4 pb-3 pt-2">
                        <div className="flex justify-between py-1 text-xs text-gray-500">
                          <span>{memberHeading(members)}</span>
                          <span>Share of {allocation.type}</span>
                        </div>
                        <ul className="max-h-96 divide-y divide-[#102319]/10 overflow-y-auto">
                          {members.map((member, index) => (
                            <li key={`${member.kind}-${member.ticker || ''}-${member.name || ''}-${member.accountName || ''}-${index}`} className="flex items-start justify-between gap-3 py-2">
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-sm text-white">{memberName(member)}</div>
                                {memberDetail(member) && (
                                  <div className="text-xs text-gray-500">{memberDetail(member)}</div>
                                )}
                              </div>
                              <div className="shrink-0 text-right">
                                <div className="text-sm text-white">{formatCurrency(member.value)}</div>
                                <div className="text-xs text-gray-500">
                                  {allocation.value !== 0 ? `${((member.value / allocation.value) * 100).toFixed(1)}%` : '—'}
                                </div>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {activeTab === 'holdings' && (
        <div className="space-y-6">
          {holdings && holdings.length > 0 ? (
            <>
              {/* Horizontal Bar Chart */}
              <div className="rounded-2xl border border-[#102319]/12 bg-[#fffdf5] p-6">
                <ResponsiveContainer width="100%" height={Math.min(500, holdingsBarData.length * 40)}>
                  <BarChart
                    data={holdingsBarData}
                    layout="vertical"
                    margin={{ top: 5, right: 30, left: 90, bottom: 5 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#D6DBD1" />
                    <XAxis
                      type="number"
                      stroke="#66736B"
                      style={{ fontSize: '12px' }}
                      tickFormatter={formatCurrency}
                    />
                    <YAxis
                      type="category"
                      dataKey="ticker"
                      stroke="#66736B"
                      style={{ fontSize: '12px' }}
                      width={80}
                      tick={{ fill: '#66736B' }}
                    />
                    <Tooltip
                      formatter={(value: number, name: string, props: { payload?: { percentage: number; ticker?: string; quantity: number; price: number; name: string } }) => {
                        const data = props.payload;
                        if (!data) return [`${formatCurrency(value)}`, name];
                        const tooltipLines = [
                          `${formatCurrency(value)} (${data.percentage.toFixed(1)}%)`,
                          data.ticker ? `Ticker: ${data.ticker}` : null,
                          `Qty: ${data.quantity.toLocaleString()}`,
                          data.price > 0 ? `Price: ${formatCurrency(data.price)}/share` : null
                        ].filter(Boolean);
                        return tooltipLines;
                      }}
                      labelFormatter={(label) => `Holding: ${label}`}
                      contentStyle={{
                        backgroundColor: '#102319',
                        border: '1px solid #486657',
                        borderRadius: '8px',
                        color: '#fff'
                      }}
                      itemStyle={{ color: '#fff' }}
                      labelStyle={{ color: '#fff' }}
                    />
                    <Bar
                      dataKey="value"
                      fill="#397052"
                      background={{ fill: '#e3e7de' }}
                      radius={[0, 4, 4, 0]}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>

              {/* Holdings Details List */}
              <div className="space-y-2 max-h-96 overflow-y-auto">
                {holdingsBarData.map((holdingData, index) => {
                  const holding = holdingData.holding;
                  return (
                    <div key={holding.id || holding.security_id} className="rounded-xl border border-[#102319]/10 bg-[#f8f7ef] p-4">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center space-x-3 flex-1">
                          <div
                            className="w-4 h-4 rounded flex-shrink-0"
                            style={{ backgroundColor: COLORS[index % COLORS.length] }}
                          />
                          <div className="flex-1 min-w-0">
                            <div className="font-medium text-white truncate">
                              {holding.security_name || holding.name || 'Unknown Security'}
                            </div>
                            <div className="text-sm text-gray-400">
                              {normalizeAssetType(holding.security_type || holding.type)}
                              {holding.ticker_symbol && ` • ${holding.ticker_symbol}`}
                            </div>
                            <div className="text-xs text-gray-500 mt-1">
                              Qty: {holding.quantity?.toLocaleString() || 'N/A'}
                              {holding.institution_price !== null && holding.institution_price > 0 && ` • ${formatCurrency(holding.institution_price)}/share`}
                            </div>
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="font-semibold text-white text-lg">
                            {holdingData.value === null ? 'Value unavailable' : formatCurrency(holdingData.value)}
                          </div>
                          <div className="text-sm text-gray-400">
                            {holdingData.percentage.toFixed(1)}%
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <div className="text-gray-400 text-center py-8">
              No holdings data available
            </div>
          )}
        </div>
      )}

      {activeTab === 'transactions' && (
        <div className="space-y-4 max-h-96 overflow-y-auto">
          {transactions && transactions.length > 0 ? (
            transactions.map((transaction) => (
              <div key={transaction.id || transaction.transaction_id} className="rounded-xl border border-[#102319]/10 bg-[#f8f7ef] p-4">
                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-3 flex-1">
                    <div className="text-2xl">
                      {getAssetTypeIcon(normalizeAssetType(transaction.security_type || transaction.type))}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-white truncate">
                        {transaction.security_name || transaction.name || 'Unknown Security'}
                      </div>
                      <div className="text-sm text-gray-400">
                        {normalizeLabel(transaction.snapTradeData?.activity_type || transaction.type)} • {transaction.date}
                        {transaction.ticker_symbol && ` • ${transaction.ticker_symbol}`}
                        {transaction.snapTradeData?.account_name && ` • ${transaction.snapTradeData.account_name}`}
                      </div>
                      <div className="text-xs text-gray-500">
                        Quantity: {transaction.quantity?.toLocaleString() || 'N/A'}
                        {transaction.snapTradeData?.description && ` • ${transaction.snapTradeData.description}`}
                        {transaction.snapTradeData?.fee && transaction.snapTradeData.fee > 0 && ` • Fee: ${formatCurrency(transaction.snapTradeData.fee)}`}
                      </div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className={`font-semibold ${
                      transaction.amount > 0 ? 'text-green-400' : 'text-red-400'
                    }`}>
                      {formatCurrency(Math.abs(transaction.amount || 0))}
                    </div>
                    <div className="text-sm text-gray-400">
                      {normalizeLabel(transaction.snapTradeData?.activity_type || transaction.type)}
                    </div>
                  </div>
                </div>
              </div>
            ))
          ) : (
            <div className="text-gray-400 text-center py-8">
              No transaction data available
            </div>
          )}
        </div>
      )}
    </div>
  );
}
