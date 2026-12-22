/**
 * Keys that let another app read one account through /api/v1.
 *
 * Only a hash is stored. A plain SHA-256 is enough because the key is 32 random
 * bytes, not a password someone chose: there is nothing to guess from the hash,
 * and it can be looked up by index on every request.
 */

import crypto from 'crypto';
import { getPrismaClient } from '../prisma-client';

/** Marks the string as ours, for people and for secret scanners. */
const API_KEY_PREFIX = 'linc_';
const API_KEY_BYTES = 32;
const API_KEY_PATTERN = new RegExp(`^${API_KEY_PREFIX}[a-f0-9]{${API_KEY_BYTES * 2}}$`);
/** How much of a key is kept readable, to tell one from another in a list. */
const DISPLAY_PREFIX_LENGTH = API_KEY_PREFIX.length + 6;
const NAME_MAX_LENGTH = 100;
/** Each key has its own request allowance, so an account cannot collect them without end. */
export const MAX_LIVE_KEYS = 10;
const LAST_USED_WRITE_INTERVAL_MS = 60 * 1000;

/** A key could not be made as asked. The message is for the person asking. */
export class ApiKeyInputError extends Error {}

export interface ApiKeySummary {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

const SUMMARY_FIELDS = {
  id: true, name: true, prefix: true, createdAt: true, lastUsedAt: true, revokedAt: true,
} as const;

export function hashApiKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

/** Create a key. The returned `key` is the only copy: it cannot be read back. */
export async function createApiKey(userId: string, name: string): Promise<{ key: string; summary: ApiKeySummary }> {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > NAME_MAX_LENGTH) {
    throw new ApiKeyInputError(`Name the key, in ${NAME_MAX_LENGTH} characters or fewer.`);
  }
  return getPrismaClient().$transaction(async tx => {
    // Both the profile page and CLI take the same per-user lock before counting.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(872014275, hashtext(${userId}))`;
    if (await tx.apiKey.count({ where: { userId, revokedAt: null } }) >= MAX_LIVE_KEYS) {
      throw new ApiKeyInputError(`You already have ${MAX_LIVE_KEYS} keys. Revoke one you no longer use first.`);
    }
    const key = `${API_KEY_PREFIX}${crypto.randomBytes(API_KEY_BYTES).toString('hex')}`;
    const summary = await tx.apiKey.create({
      data: { userId, name: trimmed, keyHash: hashApiKey(key), prefix: key.slice(0, DISPLAY_PREFIX_LENGTH) },
      select: SUMMARY_FIELDS,
    });
    return { key, summary };
  }, { isolationLevel: 'ReadCommitted' });
}

export async function listApiKeys(userId: string): Promise<ApiKeySummary[]> {
  return getPrismaClient().apiKey.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    select: SUMMARY_FIELDS,
  });
}

/** False when the user has no such key. Retrying an owned revocation succeeds. */
export async function revokeApiKey(userId: string, id: string): Promise<boolean> {
  const prisma = getPrismaClient();
  const { count } = await prisma.apiKey.updateMany({
    where: { id, userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (count > 0) return true;
  return Boolean(await prisma.apiKey.findFirst({
    where: { id, userId, revokedAt: { not: null } },
    select: { id: true },
  }));
}

/** The key's row and its owner. Null for anything that is not a live key. */
export async function findLiveApiKey(presented: string) {
  // Anything that is not shaped like a key never reaches the database.
  if (!API_KEY_PATTERN.test(presented)) return null;
  const row = await getPrismaClient().apiKey.findUnique({
    where: { keyHash: hashApiKey(presented) },
    select: {
      id: true,
      revokedAt: true,
      user: {
        select: {
          id: true, email: true, tier: true, isActive: true,
          subscriptionStatus: true, emailVerificationPending: true,
        },
      },
    },
  });
  return row && !row.revokedAt ? { id: row.id, user: row.user } : null;
}

/** Record a use, at most once a minute so a polling app is not a write per read. */
export async function touchApiKey(id: string, now = new Date()): Promise<void> {
  const staleBefore = new Date(now.getTime() - LAST_USED_WRITE_INTERVAL_MS);
  await getPrismaClient().apiKey.updateMany({
    where: { id, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: staleBefore } }] },
    data: { lastUsedAt: now },
  });
}
