import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import VerifyEmailForm from '@/components/VerifyEmailForm';
import {
  pushTrialVerifyError,
  pushTrialSignupCompleted,
  pushTrialVerifySubmit,
  pushTrialVerifySuccess,
  pushTrialVerifyViewed,
} from '@/lib/dataLayer';
import {
  beginFreeTrialSignupFlow,
  TRIAL_SIGNUP_FLOW_STORAGE_KEY,
} from '@/lib/trial-signup-flow';

const push = jest.fn();
const replace = jest.fn();
let searchParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace }),
  useSearchParams: () => searchParams,
}));
jest.mock('@/lib/dataLayer', () => ({
  pushTrialVerifyError: jest.fn(),
  pushTrialSignupCompleted: jest.fn(),
  pushTrialVerifySubmit: jest.fn(),
  pushTrialVerifySuccess: jest.fn(),
  pushTrialVerifyViewed: jest.fn(),
}));

const mockPushTrialVerifyError = jest.mocked(pushTrialVerifyError);
const mockPushTrialVerifySubmit = jest.mocked(pushTrialVerifySubmit);
const mockPushTrialVerifySuccess = jest.mocked(pushTrialVerifySuccess);
const mockPushTrialVerifyViewed = jest.mocked(pushTrialVerifyViewed);

/** Answers `GET /auth/profile` with this account and every other call with ok. */
function profileFetch(user: Record<string, unknown>) {
  return jest.fn((input: RequestInfo | URL) => Promise.resolve({
    ok: true,
    json: async () => (String(input).includes('/auth/profile') ? { user } : { success: true }),
  })) as jest.Mock;
}

function enterCode(code = '123456') {
  fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: /Verify email/i }));
}

describe('VerifyEmailForm', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    searchParams = new URLSearchParams();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('does not label an ordinary verification visit as a free-trial continuation', () => {
    render(<VerifyEmailForm />);

    expect(mockPushTrialVerifyViewed).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Skip for now' })).toBeNull();
    expect(screen.getByRole('button', { name: /Verify email/i })).toHaveAttribute(
      'data-cs-override-id',
      'form-submit-verify-email',
    );
  });

  it('tracks a trial verification rejection once with no code or server message', async () => {
    searchParams = new URLSearchParams('signup_flow=free_trial');
    expect(beginFreeTrialSignupFlow()).toBe(true);
    localStorage.setItem('auth_token', 'registration-token');
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'Invalid verification code 123456' }),
    });

    const { rerender } = render(<VerifyEmailForm />);
    await waitFor(() => expect(mockPushTrialVerifyViewed).toHaveBeenCalledTimes(1));
    rerender(<VerifyEmailForm />);
    expect(mockPushTrialVerifyViewed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link', { name: 'Skip for now' })).toBeNull();

    enterCode();

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Invalid verification code'));
    expect(mockPushTrialVerifySubmit).toHaveBeenCalledTimes(1);
    expect(mockPushTrialVerifySubmit).toHaveBeenCalledWith();
    expect(mockPushTrialVerifyError).toHaveBeenCalledWith('server_rejected');
    expect(mockPushTrialVerifyError).not.toHaveBeenCalledWith(expect.stringContaining('123456'));
    expect(mockPushTrialVerifySuccess).not.toHaveBeenCalled();
  });

  it('tracks backend-confirmed verification and opens the workspace on the same session', async () => {
    searchParams = new URLSearchParams('signup_flow=free_trial');
    beginFreeTrialSignupFlow();
    localStorage.setItem('auth_token', 'registration-token');
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });

    render(<VerifyEmailForm />);
    await waitFor(() => expect(mockPushTrialVerifyViewed).toHaveBeenCalledTimes(1));
    jest.useFakeTimers();

    await act(async () => {
      enterCode('654321');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockPushTrialVerifySubmit).toHaveBeenCalledTimes(1);
    expect(mockPushTrialVerifySuccess).toHaveBeenCalledTimes(1);
    expect(pushTrialSignupCompleted).toHaveBeenCalledWith('verification_code');
    expect(mockPushTrialVerifyError).not.toHaveBeenCalled();
    // The registration session is what carries the visitor into the app, so it
    // must survive verification rather than being traded for a fresh sign-in.
    expect(localStorage.getItem('auth_token')).toBe('registration-token');

    act(() => {
      jest.advanceTimersByTime(2000);
    });
    expect(push).toHaveBeenCalledWith('/app');
    expect(push).not.toHaveBeenCalledWith(expect.stringContaining('/login'));
    // The no-card funnel ends here now, so its attribution record must not be
    // left behind to claim a later auth page in this tab.
    expect(sessionStorage.getItem(TRIAL_SIGNUP_FLOW_STORAGE_KEY)).toBeNull();
  });

  /*
   * The code is required for every new signup: the API refuses the session
   * until it is entered, so the page offers no way past it, and says which
   * address the code went to so a typo is caught before anyone waits.
   */
  it('offers no way past the code to a new signup, and names the address it went to', async () => {
    searchParams = new URLSearchParams('signup_flow=free_trial');
    beginFreeTrialSignupFlow();
    localStorage.setItem('auth_token', 'registration-token');
    global.fetch = profileFetch({ email: 'new@example.com', emailVerified: false, emailVerificationPending: true });

    render(<VerifyEmailForm />);

    await waitFor(() => expect(screen.getByText(/we sent to new@example\.com/)).toBeInTheDocument());
    expect(screen.queryByRole('link', { name: 'Skip for now' })).toBeNull();
    expect(push).not.toHaveBeenCalled();
  });

  // Accounts from before the code was required are left as they were.
  it('still lets an account from before the code was required skip it', async () => {
    localStorage.setItem('auth_token', 'old-token');
    global.fetch = profileFetch({ email: 'old@example.com', emailVerified: false, emailVerificationPending: false });

    render(<VerifyEmailForm />);

    const skip = await screen.findByRole('link', { name: 'Skip for now' });
    expect(skip).toHaveAttribute('href', '/app');
    fireEvent.click(skip);
    expect(pushTrialSignupCompleted).not.toHaveBeenCalled();
  });

  it('signs out of a session registered under the wrong address', async () => {
    localStorage.setItem('auth_token', 'registration-token');
    global.fetch = profileFetch({ email: 'typo@example.con', emailVerified: false, emailVerificationPending: true });

    render(<VerifyEmailForm />);
    fireEvent.click(screen.getByRole('button', { name: 'Wrong address? Sign out' }));

    expect(localStorage.getItem('auth_token')).toBeNull();
    expect(push).toHaveBeenCalledWith('/login');
  });

  /*
   * Sent here from sign-in or a refused page, the registration code has
   * usually expired. One fresh code, then the flag leaves the address so a
   * reload does not mail another.
   */
  it('asks for one fresh code when sent here to verify, then drops the request from the URL', async () => {
    searchParams = new URLSearchParams('send=1');
    localStorage.setItem('auth_token', 'returning-token');
    global.fetch = profileFetch({ email: 'new@example.com', emailVerified: false, emailVerificationPending: true });

    const { rerender } = render(<VerifyEmailForm />);
    rerender(<VerifyEmailForm />);

    await waitFor(() => expect(screen.getByText('We sent a new code to your inbox.')).toBeInTheDocument());
    const sends = (global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes('/auth/resend-verification'));
    expect(sends).toHaveLength(1);
    expect(replace).toHaveBeenCalledWith('/verify-email');
  });

  it('does not mail a code on an ordinary visit', async () => {
    localStorage.setItem('auth_token', 'registration-token');
    global.fetch = profileFetch({ email: 'new@example.com', emailVerified: false, emailVerificationPending: true });

    render(<VerifyEmailForm />);
    await waitFor(() => expect(screen.getByText(/we sent to new@example\.com/)).toBeInTheDocument());

    const sends = (global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url).includes('verification'));
    expect(sends).toHaveLength(0);
    expect(replace).not.toHaveBeenCalled();
  });

  /*
   * The paid funnel used to hand Stripe context forward through the login URL
   * so the sign-in page could show a "subscription is ready" banner. There is
   * no sign-in page in this path any more, and the checkout was already linked
   * to the account at registration, so none of it should follow the visitor.
   */
  it('opens the workspace after a paid-checkout verification without a sign-in detour', async () => {
    searchParams = new URLSearchParams(
      'subscription=active&tier=premium&email=buyer%40example.com&session_id=cs_test_123',
    );
    localStorage.setItem('auth_token', 'registration-token');
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });

    render(<VerifyEmailForm />);
    jest.useFakeTimers();

    await act(async () => {
      enterCode('654321');
      await Promise.resolve();
      await Promise.resolve();
    });

    act(() => {
      jest.advanceTimersByTime(2000);
    });

    expect(push).toHaveBeenCalledWith('/app');
    expect(push).not.toHaveBeenCalledWith(expect.stringContaining('/login'));
    expect(push).not.toHaveBeenCalledWith(expect.stringContaining('cs_test_123'));
    expect(localStorage.getItem('auth_token')).toBe('registration-token');
  });

  /*
   * Link-proved calculator signups never receive a code. If a stale client (or a
   * bookmark) still lands here, bounce into the app instead of waiting forever.
   */
  it('sends an already-verified registration straight into the workspace', async () => {
    searchParams = new URLSearchParams('signup_flow=free_trial');
    beginFreeTrialSignupFlow();
    localStorage.setItem('auth_token', 'registration-token');
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ user: { emailVerified: true } }),
    });

    render(<VerifyEmailForm />);

    await waitFor(() => expect(push).toHaveBeenCalledWith('/app'));
    expect(localStorage.getItem('auth_token')).toBe('registration-token');
    expect(mockPushTrialVerifySubmit).not.toHaveBeenCalled();
    expect(pushTrialSignupCompleted).toHaveBeenCalledWith('already_verified');
    expect(pushTrialSignupCompleted).toHaveBeenCalledTimes(1);
  });

  /*
   * A slow mount-time /auth/profile can observe the account only after the
   * verify POST has already committed. Without discarding that probe, the
   * session would be labeled already_verified and the real code path would
   * suppress trial_verify_success / verification_code.
   */
  it('keeps a successful code verification when the profile probe returns later', async () => {
    searchParams = new URLSearchParams('signup_flow=free_trial');
    beginFreeTrialSignupFlow();
    localStorage.setItem('auth_token', 'registration-token');

    let resolveProfile: (value: {
      ok: boolean;
      json: () => Promise<{ user: { emailVerified: boolean } }>;
    }) => void = () => undefined;
    const profilePromise = new Promise<{
      ok: boolean;
      json: () => Promise<{ user: { emailVerified: boolean } }>;
    }>((resolve) => {
      resolveProfile = resolve;
    });

    global.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/profile')) return profilePromise;
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true }),
      });
    }) as jest.Mock;

    render(<VerifyEmailForm />);
    await waitFor(() => expect(mockPushTrialVerifyViewed).toHaveBeenCalledTimes(1));
    jest.useFakeTimers();

    await act(async () => {
      enterCode('654321');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(pushTrialSignupCompleted).toHaveBeenCalledWith('verification_code');
    expect(mockPushTrialVerifySuccess).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveProfile({
        ok: true,
        json: async () => ({ user: { emailVerified: true } }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(pushTrialSignupCompleted).toHaveBeenCalledTimes(1);
    expect(pushTrialSignupCompleted).not.toHaveBeenCalledWith('already_verified');
  });

  it('uses the network category when the verification request cannot be sent', async () => {
    searchParams = new URLSearchParams('signup_flow=free_trial');
    beginFreeTrialSignupFlow();
    global.fetch = jest.fn().mockRejectedValue(new Error('code=123456'));

    render(<VerifyEmailForm />);
    await waitFor(() => expect(mockPushTrialVerifyViewed).toHaveBeenCalledTimes(1));
    enterCode();

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Network error'));
    expect(mockPushTrialVerifyError).toHaveBeenCalledWith('network_error');
    expect(mockPushTrialVerifyError).not.toHaveBeenCalledWith(expect.stringContaining('123456'));
  });
});
