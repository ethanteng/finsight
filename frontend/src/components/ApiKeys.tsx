"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useDialog } from './ui/dialog';

/**
 * API keys, in Account Settings: optional, and one button until there is a key.
 *
 * A key lets another app read this account through /api/v1. The server keeps
 * only a hash, so a new key is shown here once, held in this component's state
 * and nowhere else, and dropped when the user is done with it.
 */

interface ApiKey {
  id: string;
  name: string;
  /** The key's first characters, to tell one from another. */
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

const BUTTON = 'rounded px-4 py-2 text-sm transition-colors disabled:opacity-60';
const PRIMARY = `${BUTTON} bg-blue-600 text-white hover:bg-blue-700`;
const QUIET = `${BUTTON} border border-gray-600 hover:bg-gray-700`;

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatLastUsed(value: string | null, now = Date.now()): string {
  if (!value) return 'Not used yet';
  const minutes = Math.floor((now - new Date(value).getTime()) / 60_000);
  const ago = (count: number, unit: string) => `Last used ${count} ${unit}${count === 1 ? '' : 's'} ago`;
  if (minutes < 1) return 'Last used just now';
  if (minutes < 60) return ago(minutes, 'minute');
  if (minutes < 24 * 60) return ago(Math.floor(minutes / 60), 'hour');
  return `Last used ${formatDate(value)}`;
}

async function request(path: string, init: RequestInit = {}) {
  const base = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
  const response = await fetch(`${base}/api/api-keys${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${localStorage.getItem('auth_token')}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  return { ok: response.ok, body: await response.json().catch(() => ({})) };
}

export default function ApiKeys() {
  // Null until the list is known, so the box never offers a first key to someone who has one.
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [writing, setWriting] = useState<'create' | 'revoke' | null>(null);
  const saving = writing !== null;
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; key: string } | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const createdRef = useRef<HTMLDivElement>(null);
  const writePending = useRef(false);
  const loadSequence = useRef(0);
  const { showError, showConfirm, dialog } = useDialog();

  const load = useCallback(async () => {
    if (!localStorage.getItem('auth_token')) return;
    const sequence = ++loadSequence.current;
    setLoading(true);
    setLoadFailed(false);
    try {
      const { ok, body } = await request('');
      if (sequence !== loadSequence.current) return;
      if (ok && Array.isArray(body.keys)) {
        const loaded: ApiKey[] = body.keys;
        setKeys(loaded);
        setCreated(current => current && !loaded.some(key => key.id === current.id) ? null : current);
        return loaded;
      }
      setLoadFailed(true);
    } catch {
      if (sequence === loadSequence.current) setLoadFailed(true);
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  // The key appears where the form was: move there, so it is read out and not missed.
  useEffect(() => { if (created) createdRef.current?.focus(); }, [created]);

  const closeForm = () => {
    setNaming(false);
    setName('');
    setFormError(null);
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (writePending.current || loading || loadFailed) return;
    if (!name.trim()) {
      setFormError('Give the key a name so you can recognize it later.');
      return;
    }
    writePending.current = true;
    setWriting('create');
    setFormError(null);
    try {
      const { ok, body } = await request('', { method: 'POST', body: JSON.stringify({ name: name.trim() }) });
      if (!ok || !body.key || !body.apiKey) {
        await load();
        setFormError(body.error || 'Could not confirm creation. Check the list and revoke the new key if it was created.');
        return;
      }
      setKeys(current => [body.apiKey, ...(current ?? [])]);
      setCopyState('idle');
      setCreated({ id: body.apiKey.id, key: body.key });
      closeForm();
    } catch {
      await load();
      setFormError('Could not confirm creation. Check the list and revoke the new key if it was created.');
    } finally {
      writePending.current = false;
      setWriting(null);
    }
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.key);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  const revoke = async (key: ApiKey) => {
    if (writePending.current || loading || loadFailed) return;
    // Nothing is disabled until the answer: the dialog hands focus back to the
    // button that opened it, and a disabled button cannot take it.
    const confirmed = await showConfirm({
      title: `Revoke ${key.name}?`,
      message: 'The app using this key loses access right away. This can’t be undone, but you can create a new key at any time.',
      confirmLabel: 'Revoke Key',
      cancelLabel: 'Keep Key',
    });
    if (!confirmed || writePending.current) return;
    writePending.current = true;
    setWriting('revoke');
    try {
      const { ok, body } = await request(`/${encodeURIComponent(key.id)}`, { method: 'DELETE' });
      if (!ok || body.success !== true) {
        const loaded = await load();
        if (!loaded || loaded.some(item => item.id === key.id)) {
          void showError(body.error || 'Could not confirm revocation. It may still work, so please try again.');
        }
        return;
      }
      setKeys(current => current?.filter(({ id }) => id !== key.id) ?? null);
      setCreated(current => (current?.id === key.id ? null : current));
    } catch {
      const loaded = await load();
      if (!loaded || loaded.some(item => item.id === key.id)) {
        void showError('Could not confirm revocation. It may still work, so please try again.');
      }
    } finally {
      writePending.current = false;
      setWriting(null);
    }
  };

  return (
    <div className="border border-gray-600 rounded-lg p-4 space-y-4">
      <div>
        <h4 className="font-medium mb-2">API Keys</h4>
        <p className="text-gray-400 text-sm">
          Optional. Lets another app read your balances, history and transactions.
          A key can&rsquo;t move money or change anything here.
        </p>
      </div>

      {loadFailed && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-sm text-red-400">Could not load your API keys.</p>
          <button type="button" disabled={saving} onClick={() => void load()} className={QUIET}>Try Again</button>
        </div>
      )}

      {created && (
        <div
          ref={createdRef}
          tabIndex={-1}
          role="group"
          aria-label="Your new API key"
          className="space-y-3 rounded-lg border border-green-700 bg-green-900/20 p-4 focus:outline-none"
        >
          <div>
            <p className="font-semibold">Copy your key now</p>
            <p className="mt-1 text-sm text-gray-300">
              This is the only time it&rsquo;s shown. If you lose it, revoke it and create another.
            </p>
          </div>
          <div className="flex flex-wrap items-stretch gap-3">
            {/* Masked from session recordings: this is a credential. */}
            <code
              data-cs-mask
              className="min-w-0 flex-[1_1_15rem] select-all break-all rounded border border-gray-600 bg-gray-800 px-3 py-2 font-mono text-[13px] leading-5"
            >
              {created.key}
            </code>
            <button type="button" onClick={() => void copy()} className={`${PRIMARY} min-w-[92px]`}>
              {copyState === 'copied' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p role="status" className={copyState === 'failed' ? 'text-sm text-red-400' : 'sr-only'}>
            {copyState === 'failed' && 'Your browser blocked copying. Select the key above and copy it yourself.'}
            {copyState === 'copied' && 'Key copied.'}
          </p>
          <p className="text-sm text-gray-300">
            Treat it like a password: anyone who has it can read your finances.
            Keep it on the app&rsquo;s server, not in a web page.
          </p>
          <button type="button" onClick={() => setCreated(null)} className={QUIET}>Done</button>
        </div>
      )}

      {keys && keys.length > 0 && (
        <ul className="border-t border-gray-600">
          {keys.map(key => (
            <li key={key.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-600 py-3">
              <div className="min-w-0 flex-[1_1_12rem]">
                <p className="break-words text-sm font-semibold">
                  {key.name} <span className="ml-1 font-mono text-[13px] font-normal text-gray-400">{key.prefix}…</span>
                </p>
                <p className="mt-0.5 text-[13px] text-gray-400">
                  Created {formatDate(key.createdAt)} · {formatLastUsed(key.lastUsedAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void revoke(key)}
                disabled={saving || loading || loadFailed}
                aria-label={`Revoke ${key.name}`}
                className={`${BUTTON} border border-red-600 text-red-400 hover:bg-gray-700`}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}

      {naming && (
        <form onSubmit={create} className="space-y-3">
          <label htmlFor="api-key-name" className="block text-sm font-medium">What will use this key?</label>
          <div className="flex flex-wrap gap-3">
            <input
              id="api-key-name"
              type="text"
              autoFocus
              autoComplete="off"
              maxLength={100}
              placeholder="Home dashboard"
              value={name}
              disabled={saving}
              onChange={event => { setName(event.target.value); setFormError(null); }}
              aria-invalid={formError ? true : undefined}
              aria-describedby={formError ? 'api-key-name-error' : undefined}
              className="min-w-0 flex-[1_1_14rem] rounded border px-3 py-2 text-sm"
            />
            <button type="submit" disabled={saving || loading || loadFailed} className={PRIMARY}>{writing === 'create' ? 'Creating...' : 'Create Key'}</button>
            <button type="button" onClick={closeForm} disabled={saving} className={QUIET}>Cancel</button>
          </div>
          {formError && <p id="api-key-name-error" role="alert" className="text-sm text-red-400">{formError}</p>}
        </form>
      )}

      {keys && !naming && !created && (
        <button
          type="button"
          onClick={() => setNaming(true)}
          disabled={saving || loading || loadFailed}
          className={keys.length > 0 ? QUIET : `${BUTTON} bg-slate-600 hover:bg-slate-700`}
        >
          {keys.length > 0 ? 'Create Another Key' : 'Create API Key'}
        </button>
      )}
      {dialog}
    </div>
  );
}
