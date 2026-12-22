/**
 * The read-only API another app uses to read one account. See
 * docs/READ_ONLY_API.md.
 *
 * Every route here is a GET and is reached only with an API key. Keep it that
 * way: a key is long-lived and sits in someone else's app, so it must never be
 * able to change anything.
 */

import express, { type Response } from 'express';
import { requireApiKey, type ApiKeyRequest } from '../auth/api-key-auth';
import { isCalendarDate } from '../cash-flow/calendar';
import { getApiHistory, getApiSummary, getApiTransactions, type DateRange } from '../services/read-only-api';
import { createFixedWindowRateLimit, positiveIntFromEnv } from './fixed-window-rate-limit';

const DEFAULT_TRANSACTION_LIMIT = 50;
const MAX_TRANSACTION_LIMIT = 500;

const router = express.Router();

router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireApiKey);
router.use(createFixedWindowRateLimit({
  limit: positiveIntFromEnv('READ_ONLY_API_RATE_LIMIT', 60),
  trustedHops: 1,
  keyBy: req => (req as ApiKeyRequest).apiKeyId,
}));

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

function parseRange(query: Record<string, unknown>): Parsed<DateRange> {
  const range: DateRange = { from: null, to: null };
  for (const name of ['from', 'to'] as const) {
    const value = query[name];
    if (value === undefined) continue;
    if (!isCalendarDate(value)) return { ok: false, error: `${name} must be a date, YYYY-MM-DD.` };
    range[name] = value;
  }
  if (range.from && range.to && range.from > range.to) return { ok: false, error: 'from must not be after to.' };
  return { ok: true, value: range };
}

function parseLimit(value: unknown): Parsed<number> {
  if (value === undefined) return { ok: true, value: DEFAULT_TRANSACTION_LIMIT };
  const limit = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  return limit >= 1 && limit <= MAX_TRANSACTION_LIMIT
    ? { ok: true, value: limit }
    : { ok: false, error: `limit must be a whole number from 1 to ${MAX_TRANSACTION_LIMIT}.` };
}

/** Send a result, or the one answer for an account with nothing to report yet. */
function send(res: Response, result: object | null) {
  return result
    ? res.json(result)
    : res.status(404).json({ error: 'This account has no financial data yet.', code: 'NO_DATA' });
}

router.get('/summary', async (req: ApiKeyRequest, res) => {
  try {
    return send(res, await getApiSummary(req.user!.id));
  } catch (error) {
    console.error('API summary failed:', error);
    return res.status(500).json({ error: 'Failed to load the summary' });
  }
});

router.get('/history', async (req: ApiKeyRequest, res) => {
  const range = parseRange(req.query);
  if (!range.ok) return res.status(400).json({ error: range.error });
  try {
    return send(res, await getApiHistory(req.user!.id, range.value));
  } catch (error) {
    console.error('API history failed:', error);
    return res.status(500).json({ error: 'Failed to load the history' });
  }
});

router.get('/transactions', async (req: ApiKeyRequest, res) => {
  const range = parseRange(req.query);
  if (!range.ok) return res.status(400).json({ error: range.error });
  const limit = parseLimit(req.query.limit);
  if (!limit.ok) return res.status(400).json({ error: limit.error });
  try {
    return send(res, await getApiTransactions(req.user!.id, { ...range.value, limit: limit.value }));
  } catch (error) {
    console.error('API transactions failed:', error);
    return res.status(500).json({ error: 'Failed to load the transactions' });
  }
});

export default router;
