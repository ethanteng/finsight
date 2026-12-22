import { getPrismaClient } from '../../prisma-client';
import { ApiKeyInputError, createApiKey, MAX_LIVE_KEYS } from '../../services/api-keys';

const prisma = getPrismaClient();

afterAll(async () => { await prisma.$disconnect(); });

it('allows only one concurrent creation when exactly one API key slot remains', async () => {
  const user = await prisma.user.create({ data: { email: 'api-key-quota@example.com', passwordHash: 'test' } });
  try {
    for (let index = 0; index < MAX_LIVE_KEYS - 1; index++) {
      await createApiKey(user.id, `Key ${index}`);
    }
    const results = await Promise.allSettled([
      createApiKey(user.id, 'Concurrent A'),
      createApiKey(user.id, 'Concurrent B'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected');
    expect(rejected).toMatchObject({ reason: expect.any(ApiKeyInputError) });
    expect(await prisma.apiKey.count({ where: { userId: user.id, revokedAt: null } })).toBe(MAX_LIVE_KEYS);
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
});
