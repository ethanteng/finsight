/**
 * Create, list and revoke the signed-in user's API keys, for the profile page.
 *
 * Reached only with a session. A key opens /api/v1 and nothing else, so a key
 * cannot make another key or outlive its own revocation. See
 * docs/READ_ONLY_API.md.
 */

import express from 'express';
import { requireAuth, type AuthenticatedRequest } from './middleware';
import { ApiKeyInputError, createApiKey, listApiKeys, revokeApiKey, type ApiKeySummary } from '../services/api-keys';

const router = express.Router();

router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(requireAuth);

const forPage = ({ id, name, prefix, createdAt, lastUsedAt }: ApiKeySummary) =>
  ({ id, name, prefix, createdAt, lastUsedAt });

// GET /api/api-keys - the keys that work, newest first
router.get('/', async (req: AuthenticatedRequest, res) => {
  try {
    const keys = await listApiKeys(req.user!.id);
    return res.json({ keys: keys.filter(key => !key.revokedAt).map(forPage) });
  } catch (error) {
    console.error('Failed to list API keys:', error);
    return res.status(500).json({ error: 'Could not load your API keys.' });
  }
});

// POST /api/api-keys - create one. The response is the only time `key` is readable.
router.post('/', async (req: AuthenticatedRequest, res) => {
  try {
    const name = req.body?.name;
    const { key, summary } = await createApiKey(req.user!.id, typeof name === 'string' ? name : '');
    return res.status(201).json({ key, apiKey: forPage(summary) });
  } catch (error) {
    if (error instanceof ApiKeyInputError) return res.status(400).json({ error: error.message });
    console.error('Failed to create an API key:', error);
    return res.status(500).json({ error: 'Could not create the key.' });
  }
});

// DELETE /api/api-keys/:id - revoke one, at once and for good
router.delete('/:id', async (req: AuthenticatedRequest, res) => {
  try {
    return (await revokeApiKey(req.user!.id, String(req.params.id)))
      ? res.json({ success: true })
      : res.status(404).json({ error: 'That key was not found, or is already revoked.' });
  } catch (error) {
    console.error('Failed to revoke an API key:', error);
    return res.status(500).json({ error: 'Could not revoke the key.' });
  }
});

export default router;
