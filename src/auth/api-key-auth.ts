import type { NextFunction, Response } from 'express';
import { accountRefusal, type AuthenticatedRequest } from './middleware';
import { extractTokenFromHeader } from './utils';
import { findLiveApiKey, touchApiKey } from '../services/api-keys';

export interface ApiKeyRequest extends AuthenticatedRequest {
  apiKeyId?: string;
}

/**
 * Authenticate a request by API key, and by nothing else.
 *
 * Mounted only on /api/v1. A key is not a session token, so `requireAuth`
 * refuses it and it can reach no other route; a session token is not a key, so
 * it is refused here. The account behind the key passes the same checks a
 * signed-in request does.
 */
export async function requireApiKey(req: ApiKeyRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const presented = extractTokenFromHeader(req.headers.authorization);
    const found = presented ? await findLiveApiKey(presented) : null;
    // One answer for missing, malformed, unknown and revoked.
    if (!found) {
      res.status(401).json({ error: 'A valid API key is required.' });
      return;
    }
    const refusal = accountRefusal(found.user);
    if (refusal) {
      res.status(refusal.status).json(refusal.body);
      return;
    }
    req.user = { id: found.user.id, email: found.user.email, tier: found.user.tier };
    req.apiKeyId = found.id;
    // Bookkeeping only: it neither delays nor fails the read.
    void touchApiKey(found.id).catch(error => console.warn('Could not record API key use:', error));
    next();
  } catch (error) {
    console.error('API key authentication failed:', error);
    res.status(500).json({ error: 'Authentication error' });
  }
}
