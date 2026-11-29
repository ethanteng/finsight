import { renderHook, waitFor } from '@testing-library/react';
import { useRedirectUnverifiedSession, VERIFY_EMAIL_SEND_PATH } from '@/lib/email-verification';

const replace = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

function answerProfile(user: Record<string, unknown>) {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ user }) });
}

describe('useRedirectUnverifiedSession', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    localStorage.setItem('auth_token', 'token');
  });

  it('sends a session still waiting on its code to the code page', async () => {
    answerProfile({ emailVerified: false, emailVerificationPending: true });

    renderHook(() => useRedirectUnverifiedSession());

    await waitFor(() => expect(replace).toHaveBeenCalledWith(VERIFY_EMAIL_SEND_PATH));
    expect(VERIFY_EMAIL_SEND_PATH).toBe('/verify-email?send=1');
    // Read-only: the profile, never /auth/verify, which records a login.
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/auth/profile'), expect.anything());
  });

  it('leaves an account from before the code was required where it is', async () => {
    answerProfile({ emailVerified: false, emailVerificationPending: false });

    renderHook(() => useRedirectUnverifiedSession());

    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    await Promise.resolve();
    expect(replace).not.toHaveBeenCalled();
  });

  it('asks nothing when disabled or signed out', () => {
    global.fetch = jest.fn();

    renderHook(() => useRedirectUnverifiedSession(false));
    localStorage.clear();
    renderHook(() => useRedirectUnverifiedSession());

    expect(global.fetch).not.toHaveBeenCalled();
  });
});
