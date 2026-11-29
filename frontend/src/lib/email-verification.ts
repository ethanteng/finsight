"use client";

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Where a session that still owes its verification code is sent.
 *
 * Every new signup proves its address with the six-digit code before the
 * workspace opens, and the API refuses it until then (`EMAIL_NOT_VERIFIED`).
 * `send=1` asks the page for a fresh code, because whoever arrives this way —
 * signing in later, or opening a bookmarked page — has usually let the
 * registration code expire. Accounts from before the code was required never
 * report `emailVerificationPending`, so they are never sent here.
 */
export const VERIFY_EMAIL_PATH = '/verify-email';
export const VERIFY_EMAIL_SEND_PARAM = 'send';
export const VERIFY_EMAIL_SEND_PATH = `${VERIFY_EMAIL_PATH}?${VERIFY_EMAIL_SEND_PARAM}=1`;

/** The API's refusal code for a session that still owes its code. */
export const EMAIL_NOT_VERIFIED_CODE = 'EMAIL_NOT_VERIFIED';

/**
 * Send an unverified session to the code page from any signed-in page that is
 * not `/app` (which checks this itself, as part of its own session check).
 *
 * Read-only on purpose: `GET /auth/profile` answers an unverified account and
 * writes nothing, where `/auth/verify` records a login. Any failure leaves the
 * page alone; the page's own requests still answer 403 for an unverified
 * account, so this is the courtesy, not the gate.
 */
export function useRedirectUnverifiedSession(enabled = true): void {
  const router = useRouter();

  useEffect(() => {
    if (!enabled) return;
    let token: string | null = null;
    try {
      token = localStorage.getItem('auth_token');
    } catch {
      return;
    }
    if (!token) return;

    const controller = new AbortController();
    const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
    void (async () => {
      try {
        const res = await fetch(`${API_URL}/auth/profile`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!res.ok || controller.signal.aborted) return;
        const data = (await res.json().catch(() => ({}))) as {
          user?: { emailVerificationPending?: boolean };
        };
        if (!controller.signal.aborted && data.user?.emailVerificationPending === true) {
          router.replace(VERIFY_EMAIL_SEND_PATH);
        }
      } catch {
        // Offline or aborted: the page's own requests report what went wrong.
      }
    })();

    return () => controller.abort();
  }, [enabled, router]);
}
