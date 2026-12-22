/** The profile page's key routes: a session's own keys, and never the key itself after creation. */

import express from 'express';
import request from 'supertest';

const prisma = {
  $transaction: jest.fn(), $executeRaw: jest.fn(),
  user: { findUnique: jest.fn() },
  apiKey: { count: jest.fn(), create: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
};
jest.mock('../../prisma-client', () => ({ getPrismaClient: () => prisma }));

import apiKeyRoutes from '../../auth/api-key-routes';
import { generateToken } from '../../auth/utils';
import { hashApiKey } from '../../services/api-keys';

const app = express();
app.use(express.json());
app.use('/api/api-keys', apiKeyRoutes);

const session = generateToken({ userId: 'user-1', email: 'user@example.com', tier: 'premium' });
const call = (method: 'get' | 'post' | 'delete', path = '', token = session) =>
  request(app)[method](`/api/api-keys${path}`).set('Authorization', `Bearer ${token}`);
const row = (id: string, change = {}) => ({
  id, name: `App ${id}`, prefix: 'linc_abc123', createdAt: new Date('2026-12-01T00:00:00.000Z'),
  lastUsedAt: null, revokedAt: null, ...change,
});

beforeEach(() => {
  jest.clearAllMocks();
  prisma.$transaction.mockImplementation(callback => callback(prisma));
  prisma.apiKey.findFirst.mockResolvedValue(null);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  prisma.user.findUnique.mockResolvedValue({
    id: 'user-1', email: 'user@example.com', tier: 'premium', isActive: true,
    subscriptionStatus: 'inactive', emailVerificationPending: false,
  });
  prisma.apiKey.count.mockResolvedValue(0);
  prisma.apiKey.create.mockImplementation(async ({ data }: any) => row('new', { name: data.name, prefix: data.prefix }));
});
afterEach(() => jest.restoreAllMocks());

it('needs a session: no token and an API key are both refused', async () => {
  const key = `linc_${'a'.repeat(64)}`;
  prisma.apiKey.findUnique.mockResolvedValue({ id: 'k1', revokedAt: null, user: { id: 'user-1' } });
  for (const method of ['get', 'post', 'delete'] as const) {
    const path = method === 'delete' ? '/k1' : '';
    expect((await request(app)[method](`/api/api-keys${path}`)).status).toBe(401);
    expect((await call(method, path, key)).status).toBe(401);
  }
  expect(prisma.apiKey.create).not.toHaveBeenCalled();
  expect(prisma.apiKey.updateMany).not.toHaveBeenCalled();
});

it('returns a new key once, and stores only its hash', async () => {
  const response = await call('post').send({ name: ' Home dashboard ' });
  expect(response.status).toBe(201);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body.key).toMatch(/^linc_[a-f0-9]{64}$/);
  expect(response.body.apiKey).toEqual({
    id: 'new', name: 'Home dashboard', prefix: response.body.key.slice(0, 11),
    createdAt: '2026-12-01T00:00:00.000Z', lastUsedAt: null,
  });
  const { data } = prisma.apiKey.create.mock.calls[0][0];
  expect(data).toMatchObject({ userId: 'user-1', keyHash: hashApiKey(response.body.key) });
  expect(JSON.stringify(data)).not.toContain(response.body.key);
});

it.each([[{}], [{ name: '  ' }], [{ name: 7 }], [{ name: 'x'.repeat(101) }]])('rejects %j as a name', async body => {
  const response = await call('post').send(body);
  expect(response.status).toBe(400);
  expect(response.body.error).toContain('Name the key');
});

it('says so at the limit', async () => {
  prisma.apiKey.count.mockResolvedValue(10);
  const response = await call('post').send({ name: 'One more' });
  expect(response.status).toBe(400);
  expect(response.body.error).toContain('Revoke one');
});

it('lists the live keys of the signed-in user', async () => {
  prisma.apiKey.findMany.mockResolvedValue([row('live'), row('gone', { revokedAt: new Date() })]);
  const response = await call('get');
  expect(prisma.apiKey.findMany.mock.calls[0][0].where).toEqual({ userId: 'user-1' });
  expect(response.body.keys.map((key: any) => key.id)).toEqual(['live']);
});

it('revokes only the signed-in user\'s own key', async () => {
  prisma.apiKey.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
  expect((await call('delete', '/k1')).status).toBe(200);
  expect(prisma.apiKey.updateMany.mock.calls[0][0].where).toEqual({ id: 'k1', userId: 'user-1', revokedAt: null });
  expect((await call('delete', '/someone-elses')).status).toBe(404);
});

it('succeeds if the signed-in user retries a revocation after losing its response', async () => {
  prisma.apiKey.updateMany.mockResolvedValue({ count: 0 });
  prisma.apiKey.findFirst.mockResolvedValue({ id: 'k1' });
  expect((await call('delete', '/k1')).status).toBe(200);
});

it('does not pass a database error on', async () => {
  prisma.apiKey.findMany.mockRejectedValue(new Error('relation "api_keys" does not exist'));
  const response = await call('get');
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ error: 'Could not load your API keys.' });
});
