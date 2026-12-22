import express from 'express';
import { requireAuth, type AuthenticatedRequest } from './middleware';
import { getPrismaClient } from '../prisma-client';
import { getLatestFinancialSnapshot } from '../services/financial-snapshot-persistence';
import {
  buildFinancesAccountDetails,
  findFinancesAccount,
  withAccountDisplayBalances,
} from '../services/finances-overview-service';
import { loadFinancesOverview } from '../services/finances-overview-loader';
import { buildAccountValueHistory } from '../services/account-value-history';
import { normalizeTimeZone } from '../domain/time-zone';
import { loadLiveAccountNames } from '../services/live-account-names';

const router = express.Router();

// One lightweight, revisioned contract for the Finances page. Heavy holdings
// and transaction arrays are intentionally omitted and loaded per account.
router.get('/overview', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const loaded = await loadFinancesOverview(req.user!.id);
    if ('missing' in loaded) {
      return loaded.missing === 'snapshot'
        ? res.status(204).send()
        : res.status(404).json({ error: 'User not found' });
    }
    return res.json(loaded.overview);
  } catch (error) {
    console.error('Failed to build finances overview:', error);
    return res.status(500).json({ error: 'Failed to load finances overview' });
  }
});

router.get('/accounts/:id/details', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!id) return res.status(400).json({ error: 'Account id is required' });
    const userId = req.user!.id;
    // Same live names the overview and the accounts-page breakdown use, so a
    // rename shows in this account's allocation before the next snapshot rebuild.
    const [snapshot, accountNames] = await Promise.all([
      getLatestFinancialSnapshot(userId, 'full'),
      loadLiveAccountNames(userId),
    ]);
    if (!snapshot) return res.status(404).json({ error: 'Financial snapshot not found' });
    const details = buildFinancesAccountDetails(snapshot as any, decodeURIComponent(id), accountNames);
    if (!details) return res.status(404).json({ error: 'Account not found in current snapshot' });
    return res.json(details);
  } catch (error) {
    console.error('Failed to load finances account details:', error);
    return res.status(500).json({ error: 'Failed to load account details' });
  }
});

// One account's value over time, for the chart in its detail view. See
// docs/ACCOUNT_VALUE_HISTORY.md for where each kind of account's series comes from.
router.get('/accounts/:id/history', requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    if (!id) return res.status(400).json({ error: 'Account id is required' });
    const userId = req.user!.id;
    const prisma = getPrismaClient();
    const [snapshot, user, recorded] = await Promise.all([
      getLatestFinancialSnapshot(userId, 'full'),
      prisma.user.findUnique({ where: { id: userId }, select: { timeZone: true } }),
      prisma.financialSummaryHistory.findMany({
        where: { userId, observationKind: 'daily' },
        select: { computedAt: true, accountValues: true },
        orderBy: { computedAt: 'asc' },
      }),
    ]);
    if (!snapshot) return res.status(404).json({ error: 'Financial snapshot not found' });
    // A snapshot written before display balances were stored gets them the way
    // the overview derives them, so the chart ends on the figure the page shows.
    const current = withAccountDisplayBalances(snapshot as any) as any;
    const account = findFinancesAccount(current, decodeURIComponent(id));
    if (!account) return res.status(404).json({ error: 'Account not found in current snapshot' });
    const computedAt = new Date(current.computedAt);
    const history = buildAccountValueHistory({
      account,
      displayBalances: current.meta?.accountDisplayBalances,
      transactions: current.transactions,
      recorded,
      reportingCurrency: typeof current.reportingCurrency === 'string' ? current.reportingCurrency : 'USD',
      timeZone: normalizeTimeZone(user?.timeZone),
      computedAt,
    });
    return res.json({ revisionId: computedAt.toISOString(), ...history });
  } catch (error) {
    console.error('Failed to load account value history:', error);
    return res.status(500).json({ error: 'Failed to load account value history' });
  }
});

export default router;
