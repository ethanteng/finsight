import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AppPageClient from '@/app/app/AppPageClient';
import {
  markFirstDecisionPending,
  resetPendingFirstDecisionCache,
} from '@/lib/pending-first-decision';

const mockRouter = { push: jest.fn(), replace: jest.fn() };
jest.mock('next/navigation', () => ({ useRouter: () => mockRouter }));
jest.mock('@/components/FinanceQA', () => ({
  __esModule: true,
  // Answering is what triggers a history reload, so the stub needs to be able
  // to fire it.
  default: ({ onNewAnswer, selectedPrompt }: { onNewAnswer?: (q: string, a: string) => void; selectedPrompt?: { structuredResponse?: { summary: string } } | null }) => (
    <>
      <button type="button" onClick={() => onNewAnswer?.('q', 'a')}>simulate answer</button>
      {selectedPrompt?.structuredResponse && <div data-testid="selected-structured-summary">{selectedPrompt.structuredResponse.summary}</div>}
    </>
  ),
}));
jest.mock('@/components/FinancialOverview', () => ({
  __esModule: true,
  default: () => <div data-testid="financial-overview" />,
}));
jest.mock('@/components/MarketNewsModal', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/PlaidLinkButton', () => ({ resetPlaidLinkInitialization: jest.fn() }));
jest.mock('@/lib/browser-time-zone', () => ({ syncStoredUserTimeZoneFromAuthUser: jest.fn() }));

const turn = (id: string, threadId: string | null, question: string, timestamp: number) => ({
  id,
  question,
  answer: `Answer for ${id}`,
  threadId,
  timestamp,
});

describe('AppPageClient decision list', () => {
  let releaseHistory: (() => void) | null = null;

  function mockApi(
    conversations: ReturnType<typeof turn>[],
    {
      holdHistory = false,
      holdHistoryAfterAnswer = false,
      laterConversations,
    }: {
      holdHistory?: boolean;
      holdHistoryAfterAnswer?: boolean;
      laterConversations?: ReturnType<typeof turn>[];
    } = {}
  ) {
    let historyCalls = 0;
    global.fetch = jest.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/verify')) {
        return Promise.resolve({ ok: true, json: async () => ({ user: { email: 'user@example.com' } }) });
      }
      if (url.includes('/api/stripe/subscription-status')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ status: 'active', tier: 'premium', accessLevel: 'full' }),
        });
      }
      if (url.includes('/conversations')) {
        historyCalls += 1;
        const body = historyCalls > 1 && laterConversations ? laterConversations : conversations;
        const payload = { ok: true, status: 200, json: async () => ({ conversations: body }) };
        const shouldHold =
          (holdHistory && historyCalls === 1) ||
          (holdHistoryAfterAnswer && historyCalls > 1);
        if (!shouldHold) return Promise.resolve(payload);
        return new Promise(resolve => {
          releaseHistory = () => resolve(payload);
        });
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });
  }

  beforeEach(() => {
    localStorage.setItem('auth_token', 'token');
    sessionStorage.clear();
    // The marker's answer is cached for the page load; each test is a new one.
    resetPendingFirstDecisionCache();
    releaseHistory = null;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('groups turns into decisions and marks the one a follow-up would continue', async () => {
    mockApi([
      turn('c3', 'thread-a', 'Confirm $125K as my target', 300),
      turn('c2', 'thread-a', 'Re-run my retirement analysis', 200),
      turn('c1', 'thread-a', 'What about retiring at 58?', 100),
      turn('other', 'thread-b', 'How is my cash position?', 50),
    ]);

    render(<AppPageClient />);

    // The newest turn is selected on load, so its decision is the active one.
    const activeDecision = await screen.findByRole('group', {
      name: 'Decision: What about retiring at 58?',
    });
    expect(activeDecision).toHaveTextContent('Resuming');
    expect(activeDecision).toHaveTextContent('3 turns');
    expect(activeDecision).toHaveTextContent('A follow-up sees these turns.');

    // The turn a follow-up continues from leads; the decision is still named by
    // the question that opened it, which is the label that survives follow-ups.
    const turnsListed = within(activeDecision)
      .getAllByRole('button')
      .map(button => button.textContent);
    expect(turnsListed[0]).toContain('Confirm $125K as my target');
    expect(turnsListed[2]).toContain('What about retiring at 58?');

    // A different decision is present but not presented as active.
    const otherDecision = screen.getByRole('group', { name: 'Decision: How is my cash position?' });
    expect(otherDecision).not.toHaveTextContent('Resuming');
    expect(otherDecision).not.toHaveTextContent('A follow-up sees these turns.');
  });

  it('passes the saved structured answer through a history reload', async () => {
    mockApi([{
      ...turn('c1', 'thread-a', 'How is my emergency fund?', 100),
      structuredResponse: { summary: 'Your emergency fund is healthy.' },
    }]);

    render(<AppPageClient />);

    expect(await screen.findByTestId('selected-structured-summary')).toHaveTextContent(
      'Your emergency fund is healthy.'
    );
  });

  it('keeps a new decision clear when a history reload lands after it', async () => {
    // Answering triggers the reload. Clicking "New decision" while it is in
    // flight must not re-select the turn that was just answered, or the thread
    // comes back and the composer refills.
    mockApi([turn('c1', 'thread-a', 'What about retiring at 58?', 100)], { holdHistory: true });

    render(<AppPageClient />);
    await waitFor(() => expect(releaseHistory).not.toBeNull());

    fireEvent.click(screen.getAllByRole('button', { name: /new decision/i })[0]);
    await act(async () => {
      releaseHistory!();
    });

    await waitFor(() =>
      expect(screen.getByRole('group', { name: 'Decision: What about retiring at 58?' })).toBeInTheDocument()
    );
    // The turn is listed, but nothing is being resumed.
    expect(screen.queryByText('Resuming')).not.toBeInTheDocument();
  });

  it('marks the decision active after a first answer with nothing previously selected', () => {
    // A fresh decision leaves nothing selected until its first answer lands.
    // Declining to select whenever the selection is null would leave the
    // sidebar showing no active thread while the composer holds one — the
    // common flow, and exactly what the highlight is for.
    mockApi([], {
      laterConversations: [
        turn('c2', 'thread-a', 'And at 60?', 200),
        turn('c1', 'thread-a', 'What about retiring at 58?', 100),
      ],
    });

    return (async () => {
      render(<AppPageClient />);
      const answerButton = await screen.findByRole('button', { name: 'simulate answer' });

      await act(async () => {
        fireEvent.click(answerButton);
      });

      const decision = await screen.findByRole('group', {
        name: 'Decision: What about retiring at 58?',
      });
      expect(decision).toHaveTextContent('Resuming');
      expect(decision).toHaveTextContent('A follow-up sees these turns.');
    })();
  });

  it('keeps a sidebar choice in another decision when a reload lands after it', async () => {
    mockApi(
      [
        turn('c2', 'thread-a', 'Re-run my retirement analysis', 200),
        turn('c1', 'thread-a', 'What about retiring at 58?', 100),
        turn('other', 'thread-b', 'How is my cash position?', 50),
      ],
      {
        holdHistoryAfterAnswer: true,
        laterConversations: [
          turn('c3', 'thread-a', 'Confirm $125K as my target', 300),
          turn('c2', 'thread-a', 'Re-run my retirement analysis', 200),
          turn('c1', 'thread-a', 'What about retiring at 58?', 100),
          turn('other', 'thread-b', 'How is my cash position?', 50),
        ],
      }
    );

    render(<AppPageClient />);
    await screen.findByRole('group', { name: 'Decision: What about retiring at 58?' });

    fireEvent.click(screen.getByRole('button', { name: 'simulate answer' }));
    await waitFor(() => expect(releaseHistory).not.toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /How is my cash position/i }));
    await act(async () => {
      releaseHistory!();
    });

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /How is my cash position/i })).toHaveAttribute(
        'aria-current',
        'true'
      )
    );
  });
  /*
   * Registration answers before it writes a saved calculator run as the
   * account's first decision, and now navigates straight here, so the first
   * history fetch can beat that insert. An empty workspace is the wrong answer
   * for someone who was promised their run.
   */
  it('waits for a first decision that registration is still writing', async () => {
    mockApi([], {
      laterConversations: [turn('seeded', null, 'Can I retire at 60?', 100)],
    });
    markFirstDecisionPending();

    render(<AppPageClient />);

    // The empty-state copy is a claim about the account, and it is not true
    // while its first decision is still being written.
    await screen.findByText('Saving the run you modeled…');
    expect(screen.queryByText('Your completed questions will appear here.')).toBeNull();

    await screen.findByRole('group', { name: 'Decision: Can I retire at 60?' }, { timeout: 5000 });
  }, 10000);

  it('does not poll for a decision when the signup saved no calculator run', async () => {
    mockApi([], {
      laterConversations: [turn('seeded', null, 'Can I retire at 60?', 100)],
    });

    render(<AppPageClient />);
    await screen.findByText('Your completed questions will appear here.');

    // Long enough to cover the whole retry budget had one been armed.
    await new Promise(resolve => setTimeout(resolve, 3200));

    expect(screen.getByText('Your completed questions will appear here.')).toBeInTheDocument();
    const historyCalls = (global.fetch as jest.Mock).mock.calls.filter(([input]) =>
      String(input).includes('/conversations'),
    );
    expect(historyCalls).toHaveLength(1);
  }, 10000);
});

describe('AppPageClient analytics opt-out', () => {
  function mockVerify(operator: boolean) {
    global.fetch = jest.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/verify')) {
        return Promise.resolve({ ok: true, json: async () => ({ user: { email: 'user@example.com' }, operator }) });
      }
      if (url.includes('/api/stripe/subscription-status')) {
        return Promise.resolve({ ok: true, json: async () => ({ status: 'active', tier: 'premium', accessLevel: 'full' }) });
      }
      if (url.includes('/conversations')) {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ conversations: [] }) });
      }
      return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
    });
  }

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('auth_token', 'token');
    resetPendingFirstDecisionCache();
  });

  it('leaves an operator’s browser out of analytics when they open the app', async () => {
    mockVerify(true);
    render(<AppPageClient />);

    await waitFor(() => expect(localStorage.getItem('asklinc_internal_analytics_browser')).toBe('1'));
  });

  it('leaves everyone else counted', async () => {
    mockVerify(false);
    render(<AppPageClient />);

    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/conversations'), expect.anything()));
    expect(localStorage.getItem('asklinc_internal_analytics_browser')).toBeNull();
  });
});

describe('AppPageClient and the verification code', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    localStorage.setItem('auth_token', 'registration-token');
    resetPendingFirstDecisionCache();
  });

  /*
   * A valid session whose code was never entered. Every request the workspace
   * makes would be refused, so it goes to the code page instead, asking for a
   * fresh code, and keeps its session for when the code is in.
   */
  it('sends a signup still waiting on its code to the code page', async () => {
    global.fetch = jest.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/verify')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ user: { email: 'new@example.com' }, emailVerificationPending: true }),
        });
      }
      return Promise.resolve({ ok: false, status: 403, json: async () => ({ code: 'EMAIL_NOT_VERIFIED' }) });
    });

    render(<AppPageClient />);

    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/verify-email?send=1'));
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining('/conversations'), expect.anything());
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/stripe/subscription-status'), expect.anything());
    expect(localStorage.getItem('auth_token')).toBe('registration-token');
  });
});
