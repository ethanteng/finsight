/** API keys are shown once, stored only as a hash, and belong to one account. */

const prisma = {
  $transaction: jest.fn(), $executeRaw: jest.fn(),
  apiKey: { count: jest.fn(), create: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
};
jest.mock('../../prisma-client', () => ({ getPrismaClient: () => prisma }));

import { createApiKey, findLiveApiKey, hashApiKey, revokeApiKey, touchApiKey } from '../../services/api-keys';

beforeEach(() => {
  jest.clearAllMocks();
  prisma.$transaction.mockImplementation(callback => callback(prisma));
  prisma.apiKey.findFirst.mockResolvedValue(null);
  prisma.apiKey.count.mockResolvedValue(0);
  prisma.apiKey.create.mockImplementation(async ({ data }: any) => ({ id: 'k1', name: data.name, prefix: data.prefix }));
});

describe('API keys', () => {
  it('stores a hash and a short prefix, never the key', async () => {
    const { key } = await createApiKey('user-1', ' Dashboard ');
    expect(key).toMatch(/^linc_[a-f0-9]{64}$/);
    const { data } = prisma.apiKey.create.mock.calls[0][0];
    expect(data).toEqual({ userId: 'user-1', name: 'Dashboard', keyHash: hashApiKey(key), prefix: key.slice(0, 11) });
  });

  it('creates a key that is then found', async () => {
    const { key } = await createApiKey('user-1', 'Dashboard');
    prisma.apiKey.findUnique.mockResolvedValue({ id: 'k1', revokedAt: null, user: { id: 'user-1' } });
    expect(await findLiveApiKey(key)).toEqual({ id: 'k1', user: { id: 'user-1' } });
    expect(prisma.apiKey.findUnique.mock.calls[0][0].where).toEqual({ keyHash: hashApiKey(key) });
  });

  it.each(['', '   ', 'x'.repeat(101)])('needs a usable name', async name => {
    await expect(createApiKey('user-1', name)).rejects.toThrow('Name the key');
    expect(prisma.apiKey.create).not.toHaveBeenCalled();
  });

  it('stops at ten live keys, not counting revoked ones', async () => {
    prisma.apiKey.count.mockResolvedValue(9);
    await expect(createApiKey('user-1', 'Tenth')).resolves.toHaveProperty('key');
    expect(prisma.apiKey.count.mock.calls[0][0].where).toEqual({ userId: 'user-1', revokedAt: null });
    prisma.apiKey.count.mockResolvedValue(10);
    await expect(createApiKey('user-1', 'Eleventh')).rejects.toThrow('You already have 10 keys');
    expect(prisma.apiKey.create).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRaw.mock.calls[0][0].join('?')).toContain('pg_advisory_xact_lock(872014275, hashtext(?))');
    expect(prisma.$executeRaw.mock.calls[0][1]).toBe('user-1');
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.apiKey.count.mock.invocationCallOrder[0]);
  });

  it('revokes only a live key of that user', async () => {
    prisma.apiKey.updateMany.mockResolvedValue({ count: 0 });
    expect(await revokeApiKey('user-2', 'k1')).toBe(false);
    expect(prisma.apiKey.updateMany.mock.calls[0][0].where).toEqual({ id: 'k1', userId: 'user-2', revokedAt: null });
  });

  it('accepts a repeated revocation of an owned key without rewriting its timestamp', async () => {
    prisma.apiKey.updateMany.mockResolvedValue({ count: 0 });
    prisma.apiKey.findFirst.mockResolvedValue({ id: 'k1' });
    expect(await revokeApiKey('user-1', 'k1')).toBe(true);
    expect(prisma.apiKey.findFirst).toHaveBeenCalledWith({
      where: { id: 'k1', userId: 'user-1', revokedAt: { not: null } }, select: { id: true },
    });
  });

  it('records a use at most once a minute', async () => {
    prisma.apiKey.updateMany.mockResolvedValue({ count: 1 });
    await touchApiKey('k1', new Date('2026-12-22T12:01:00.000Z'));
    expect(prisma.apiKey.updateMany.mock.calls[0][0].where.OR).toEqual([
      { lastUsedAt: null }, { lastUsedAt: { lt: new Date('2026-12-22T12:00:00.000Z') } },
    ]);
  });
});
