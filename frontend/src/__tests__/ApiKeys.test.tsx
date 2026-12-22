import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import ApiKeys from '@/components/ApiKeys';

const KEY = `linc_${'a'.repeat(64)}`;
const row = (id: string, name: string, lastUsedAt: string | null = null) => ({
  id, name, prefix: 'linc_abc123', createdAt: '2026-12-03T18:00:00.000Z', lastUsedAt,
});

let rows: ReturnType<typeof row>[];
let fail: Partial<Record<'GET' | 'POST' | 'DELETE', string>>;
const writeText = jest.fn();

beforeEach(() => {
  rows = [];
  fail = {};
  localStorage.setItem('auth_token', 'token');
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  global.fetch = jest.fn(async (_url: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET') as 'GET' | 'POST' | 'DELETE';
    const reply = (ok: boolean, body: unknown) => ({ ok, json: async () => body }) as Response;
    if (fail[method]) return reply(false, { error: fail[method] });
    if (method === 'POST') return reply(true, { key: KEY, apiKey: row('new', JSON.parse(init.body as string).name) });
    return reply(true, method === 'GET' ? { keys: rows } : { success: true });
  }) as unknown as typeof fetch;
});

const calls = (method: string) =>
  (global.fetch as jest.Mock).mock.calls.filter(([, init]) => (init?.method ?? 'GET') === method);

async function createKey(name = 'Home dashboard') {
  fireEvent.click(await screen.findByRole('button', { name: 'Create API Key' }));
  fireEvent.change(screen.getByLabelText('What will use this key?'), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
  return screen.findByText(KEY);
}

it('is one optional button until there is a key, and creates nothing by itself', async () => {
  render(<ApiKeys />);
  expect(await screen.findByRole('button', { name: 'Create API Key' })).toBeInTheDocument();
  expect(screen.getByText(/^Optional\./)).toBeInTheDocument();
  expect(screen.queryByRole('list')).not.toBeInTheDocument();
  expect(calls('POST')).toHaveLength(0);
});

it('shows a new key once, masked from recordings, then only its first characters', async () => {
  render(<ApiKeys />);
  const shown = await createKey(' Home dashboard ');
  expect(JSON.parse(calls('POST')[0][1].body)).toEqual({ name: 'Home dashboard' });
  expect(shown).toHaveAttribute('data-cs-mask');

  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith(KEY);

  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(screen.queryByText(KEY)).not.toBeInTheDocument();
  expect(within(screen.getByRole('list')).getByText(/linc_abc123…/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Create Another Key' })).toBeInTheDocument();
});

it('says when copying was blocked instead of claiming it worked', async () => {
  writeText.mockRejectedValue(new Error('denied'));
  render(<ApiKeys />);
  await createKey();
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  expect(await screen.findByText(/blocked copying/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Copied' })).not.toBeInTheDocument();
});

it('asks for a name before creating', async () => {
  render(<ApiKeys />);
  fireEvent.click(await screen.findByRole('button', { name: 'Create API Key' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Give the key a name');
  expect(calls('POST')).toHaveLength(0);
});

it('keeps the name typed when the server refuses, and says why', async () => {
  fail.POST = 'You already have 10 keys.';
  render(<ApiKeys />);
  fireEvent.click(await screen.findByRole('button', { name: 'Create API Key' }));
  fireEvent.change(screen.getByLabelText('What will use this key?'), { target: { value: 'Eleventh' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('You already have 10 keys.');
  expect(screen.getByLabelText('What will use this key?')).toHaveValue('Eleventh');
});

it('lists each key with when it was last used', async () => {
  rows = [row('a', 'Dashboard', new Date(Date.now() - 4 * 60_000).toISOString()), row('b', 'Spreadsheet')];
  render(<ApiKeys />);
  expect(await screen.findByText(/Created Dec 3, 2026 · Last used 4 minutes ago/)).toBeInTheDocument();
  expect(screen.getByText(/Not used yet/)).toBeInTheDocument();
});

it('revokes only after confirming', async () => {
  rows = [row('a', 'Dashboard'), row('b', 'Spreadsheet')];
  render(<ApiKeys />);
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Keep Key' }));
  expect(calls('DELETE')).toHaveLength(0);

  await waitFor(() => expect(screen.getByRole('button', { name: 'Revoke Dashboard' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Revoke Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke Key' }));
  await waitFor(() => expect(screen.queryByText('Dashboard', { exact: false, selector: 'p' })).not.toBeInTheDocument());
  expect(calls('DELETE')[0][0]).toMatch(/\/api\/api-keys\/a$/);
  expect(screen.getByRole('button', { name: 'Revoke Spreadsheet' })).toBeInTheDocument();
});

it('returns focus to the Revoke button when the user keeps the key, and leaves the open form alone', async () => {
  rows = [row('a', 'Dashboard')];
  render(<ApiKeys />);
  const revoke = await screen.findByRole('button', { name: 'Revoke Dashboard' });
  fireEvent.click(screen.getByRole('button', { name: 'Create Another Key' }));
  revoke.focus();
  fireEvent.click(revoke);
  const keep = await screen.findByRole('button', { name: 'Keep Key' });
  expect(screen.getByRole('button', { name: 'Create Key' })).toBeInTheDocument();
  fireEvent.click(keep);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep Key' })).not.toBeInTheDocument());
  expect(revoke).toHaveFocus();
});

it('keeps a key it could not revoke in the list', async () => {
  rows = [row('a', 'Dashboard')];
  fail.DELETE = 'Could not revoke the key.';
  render(<ApiKeys />);
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke Key' }));
  expect(await screen.findByText('Could not revoke the key.')).toBeInTheDocument();
  expect(screen.getByText(/Created Dec 3/)).toBeInTheDocument();
});

it('offers another try when the list does not load, rather than looking empty', async () => {
  fail.GET = 'down';
  render(<ApiKeys />);
  expect(await screen.findByText('Could not load your API keys.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Create API Key' })).not.toBeInTheDocument();
  fail = {};
  fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
  expect(await screen.findByRole('button', { name: 'Create API Key' })).toBeInTheDocument();
});

it('reloads the list when a creation succeeded but its response was lost', async () => {
  const fetchMock = global.fetch as jest.Mock;
  const normalFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      rows = [row('new', 'Dashboard')];
      throw new Error('connection lost');
    }
    return normalFetch(url, init);
  });
  render(<ApiKeys />);
  fireEvent.click(await screen.findByRole('button', { name: 'Create API Key' }));
  fireEvent.change(screen.getByLabelText('What will use this key?'), { target: { value: 'Dashboard' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
  expect(await screen.findByRole('button', { name: 'Revoke Dashboard' })).toBeInTheDocument();
  expect(await screen.findByText(/Could not confirm creation/)).toBeInTheDocument();
  expect(calls('POST')).toHaveLength(1);
});

it('reloads the list when a revocation succeeded but its response was lost', async () => {
  rows = [row('a', 'Dashboard')];
  const fetchMock = global.fetch as jest.Mock;
  const normalFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') {
      rows = [];
      throw new Error('connection lost');
    }
    return normalFetch(url, init);
  });
  render(<ApiKeys />);
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke Key' }));
  expect(await screen.findByRole('button', { name: 'Create API Key' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Revoke Dashboard' })).not.toBeInTheDocument();
});
