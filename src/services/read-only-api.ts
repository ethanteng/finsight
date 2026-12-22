/**
 * What /api/v1 returns, built from what Ask Linc has already stored. Nothing
 * here calls a bank, a brokerage or a model, so a polling app costs no
 * provider requests. See docs/READ_ONLY_API.md.
 *
 * These shapes are a contract with apps outside this repository. Add fields
 * freely; do not rename, remove or change the meaning of one.
 */

import { calendarDateFrom, addDays, type CalendarDate } from '../cash-flow/calendar';
import type { SnapshotStatus } from '../domain/financial-truth';
import { calendarDateInTimeZone, observationDateForCalendarDate } from '../domain/time-zone';
import type { BalanceKind } from '../openai/linked-data';
import { getPrismaClient } from '../prisma-client';
import { classifyAccount } from './account-classifier';
import { accountValuesForHistory } from './account-value-history';
import { toCanonicalTransaction } from './canonical-transaction-adapter';
import { FinancialHistoryService } from './financial-history-service';
import { getFinancialSnapshotForAnalysis } from './financial-snapshot-persistence';
import { loadFinancesOverview } from './finances-overview-loader';
import { accountId, type FinancesAccount } from './finances-overview-service';
import { loadLiveAccountNames } from './live-account-names';

/** How far back history goes when the caller names no start. */
const DEFAULT_HISTORY_DAYS = 365;

export interface DateRange {
  from: CalendarDate | null;
  to: CalendarDate | null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

const BALANCE_KINDS: readonly BalanceKind[] = ['cash', 'investments', 'debt'];

function balanceKind(account: FinancesAccount): BalanceKind | null {
  const { isCash, isInvestment, isDebt } = classifyAccount(account);
  if (isInvestment) return 'investments';
  if (isDebt) return 'debt';
  return isCash ? 'cash' : null;
}

/** The kinds of balance at least one account has a value for, given each account's recorded value. */
function kindsWithValue(accounts: readonly FinancesAccount[], values: unknown): Set<BalanceKind> {
  const recorded = values && typeof values === 'object' ? values as Record<string, { value?: unknown } | null> : {};
  const kinds = new Set<BalanceKind>();
  for (const account of accounts) {
    const kind = balanceKind(account);
    if (kind && typeof recorded[accountId(account)]?.value === 'number') kinds.add(kind);
  }
  return kinds;
}

/**
 * The totals, with the ones nothing reports to as null.
 *
 * The stored totals start at zero, so a zero is only a fact when an account of
 * that kind had a value to add: with none linked or entered, or none that could
 * be read, it is an empty connection. A total that is not zero came from
 * somewhere and stands. Ask Linc's own answers draw the same line
 * (`linkedOverview`). Net worth is stated from the kinds that are known and
 * says which it leaves out; with none known there is no net worth to state.
 */
function knownTotals(totals: Record<BalanceKind | 'netWorth', number>, known: ReadonlySet<BalanceKind>) {
  const total = (kind: BalanceKind) => (totals[kind] !== 0 || known.has(kind) ? totals[kind] : null);
  const netWorthLeavesOut = BALANCE_KINDS.filter(kind => total(kind) === null);
  return {
    netWorth: netWorthLeavesOut.length === BALANCE_KINDS.length ? null : totals.netWorth,
    netWorthLeavesOut,
    cash: total('cash'),
    investments: total('investments'),
    debt: total('debt'),
  };
}

/** Current totals and accounts, from the Finances page's own loader. Null before the first snapshot. */
export async function getApiSummary(userId: string) {
  const loaded = await loadFinancesOverview(userId);
  if ('missing' in loaded) return null;
  const { revision, financialOverview, accountGroups, warnings, connectionHealth } = loaded.overview;

  const { cash, investments, debt, other } = accountGroups;
  const sourceAccounts = [cash, investments, debt, other].flatMap(group => group.accounts);
  const known = kindsWithValue(sourceAccounts, accountValuesForHistory(
    sourceAccounts,
    Object.fromEntries(sourceAccounts.map(account => [accountId(account), account.displayBalance])),
    revision.reportingCurrency
  ));

  const accounts = (['cash', 'investments', 'debt', 'other'] as const).flatMap(group =>
    accountGroups[group].accounts.map((account: any) => ({
      id: accountId(account),
      name: text(account.name),
      institution: text(account.institution),
      group,
      type: text(account.subtype) ?? text(account.type),
      // Debt is a positive amount owed. Null is unknown, not zero.
      balance: account.displayBalance ?? null,
      currency: text(account.balance?.iso_currency_code) ?? revision.reportingCurrency,
      asOf: account.dataAsOf ?? null,
      isStale: account.isDataStale === true,
    }))
  );

  const reconnect = connectionHealth.reauthRequiredCount;
  return {
    currency: revision.reportingCurrency,
    status: revision.status,
    asOf: revision.newestSourceAsOf,
    oldestSourceAsOf: revision.asOf,
    computedAt: revision.computedAt,
    ...knownTotals({
      netWorth: financialOverview.netWorth,
      cash: financialOverview.totalCash,
      investments: financialOverview.totalInvestments,
      debt: financialOverview.totalDebt,
    }, known),
    homeValue: financialOverview.homeValue,
    accounts,
    warnings: [
      ...warnings.map(({ code, message }) => ({ code, message })),
      // The page shows this as a banner of its own. Here it is one more reason
      // a balance may have stopped moving.
      ...(reconnect > 0
        ? [{
            code: 'reconnect-required',
            message: `${reconnect} connection${reconnect === 1 ? ' needs' : 's need'} to be reconnected in Ask Linc before ${reconnect === 1 ? 'its' : 'their'} balances update.`,
          }]
        : []),
    ],
  };
}

const HISTORY_WARNINGS: Partial<Record<SnapshotStatus, string>> = {
  partial: 'Some connected sources were unavailable when this day was recorded, so its totals may be missing accounts or balances.',
  unavailable: 'Connected-source data was unavailable when this day was recorded.',
};

/**
 * One point per recorded day, oldest first, each with how complete and how old
 * its sources were: a day recorded during an outage can be missing an account,
 * which would otherwise read as a loss. A day with no record is absent, never filled in. */
export async function getApiHistory(userId: string, range: DateRange, now = new Date()) {
  const [user, snapshot] = await Promise.all([
    getPrismaClient().user.findUnique({ where: { id: userId }, select: { timeZone: true } }),
    // A day records each account's value but not its kind, which only the account itself says.
    getFinancialSnapshotForAnalysis(userId, { includeAccounts: true }),
  ]);
  const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts as unknown as FinancesAccount[] : [];
  // Days are the user's own calendar days, which is how history records them.
  const to = range.to ?? calendarDateInTimeZone(now, user?.timeZone ?? 'UTC');
  const from = range.from ?? addDays(to, -DEFAULT_HISTORY_DAYS);
  const rows = await FinancialHistoryService.getHistoricalSnapshots(
    userId,
    observationDateForCalendarDate(from),
    observationDateForCalendarDate(to)
  );
  return {
    from,
    to,
    points: rows.reverse().map(row => ({
      date: row.observationDate!.toISOString().slice(0, 10),
      currency: row.reportingCurrency,
      // Null on days recorded before Ask Linc kept it.
      status: row.status,
      oldestSourceAsOf: row.asOf?.toISOString() ?? null,
      ...knownTotals({
        netWorth: row.netWorth,
        cash: row.totalCash,
        investments: row.totalInvestments,
        debt: row.totalDebt,
      }, kindsWithValue(accounts, row.accountValues)),
      homeValue: row.homeValue,
      warnings: Object.entries(HISTORY_WARNINGS)
        .filter(([status]) => status === row.status)
        .map(([code, message]) => ({ code, message })),
    })),
  };
}

const MOVES_BY_PROVIDER_SIGN = new Set(['transfer_in', 'transfer_out', 'deposit', 'withdrawal', 'adjustment']);

/**
 * The amount with one meaning everywhere: positive came into the account,
 * negative left it.
 *
 * The stored `amount` cannot be passed on: a card account holds purchases as
 * positive and a bank account as negative. Income, spending and trades take
 * their direction from their type, as the cash-flow page does. A transfer does
 * not, because a card payment is typed `transfer_out` on both of its legs, so
 * it is read from the provider's own sign: Plaid counts money leaving the
 * account as positive, SnapTrade counts money arriving.
 */
function signedAmount(transaction: any, canonical: ReturnType<typeof toCanonicalTransaction>): number | null {
  if (canonical && !MOVES_BY_PROVIDER_SIGN.has(canonical.type)) return canonical.cashFlowAmount;
  const raw = transaction?.source_amount ?? transaction?.sourceAmount ?? transaction?.amount;
  const amount = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  const positiveIsMoneyIn = transaction?.source === 'snaptrade' || Boolean(transaction?.snapTradeData);
  // `|| 0` keeps a negated zero from reading as -0.
  return (positiveIsMoneyIn ? amount : -amount) || 0;
}

/** The newest transactions first, pending ones included and marked. Null before the first snapshot. */
export async function getApiTransactions(userId: string, options: DateRange & { limit: number }) {
  const [snapshot, accountNames] = await Promise.all([
    getFinancialSnapshotForAnalysis(userId, { includeAccounts: true, includeTransactions: true }),
    loadLiveAccountNames(userId),
  ]);
  if (!snapshot) return null;

  const names = new Map<string, string | null>();
  for (const account of Array.isArray(snapshot.accounts) ? snapshot.accounts as any[] : []) {
    const id = accountId(account);
    if (id) names.set(id, accountNames.get(id) ?? text(account.name));
  }

  const seen = new Set<string>();
  const transactions = [];
  for (const transaction of Array.isArray(snapshot.transactions) ? snapshot.transactions as any[] : []) {
    const id = text(transaction?.transaction_id) ?? text(transaction?.investment_transaction_id) ?? text(transaction?.id);
    const date = calendarDateFrom(transaction?.date ?? transaction?.authorized_date ?? transaction?.posted_date);
    if (!id || !date || seen.has(id)) continue;
    if ((options.from && date < options.from) || (options.to && date > options.to)) continue;
    seen.add(id);
    const canonical = toCanonicalTransaction(transaction);
    const transactionAccountId = text(transaction?.account_id) ?? text(transaction?.accountId);
    transactions.push({
      id,
      date,
      description: text(transaction?.name),
      merchant: text(transaction?.merchant_name),
      amount: signedAmount(transaction, canonical),
      currency: (text(transaction?.iso_currency_code) ?? text(transaction?.currency) ?? 'USD').toUpperCase(),
      // Null means Ask Linc could not classify it, and left it out of its totals.
      type: canonical?.type ?? null,
      category: canonical?.category ?? null,
      pending: transaction?.pending === true,
      accountId: transactionAccountId,
      accountName: transactionAccountId ? names.get(transactionAccountId) ?? null : null,
    });
  }
  transactions.sort((left, right) => right.date.localeCompare(left.date) || left.id.localeCompare(right.id));

  return {
    computedAt: new Date(snapshot.computedAt).toISOString(),
    transactions: transactions.slice(0, options.limit),
    hasMore: transactions.length > options.limit,
  };
}
