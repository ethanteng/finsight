import type { ProviderCatalog } from '../../openai/model-catalog';
import {
  assessRetirement,
  findRetirement,
  getRetirementSchedule,
  parsePublishedDate,
  parseRetirementPage,
  type RetirementSchedule,
} from '../../openai/model-retirements';
import {
  buildReport,
  ISSUE_AUTHOR,
  issueBody,
  syncIssue,
  type CheckedModel,
  type Issue,
  type IssueApi,
} from '../../../scripts/lib/model-retirement-report';

// The three layouts as published on 2026-12-21, cut down to a few rows each.
const OPENAI_PAGE = `
| Shutdown date    | Affected model | Status | Recommended replacement | Notice date |
| ---------------- | -------------- | ------ | ----------------------- | ----------- |
| **Jan 14, 2027** | <a id="gpt-4"></a>\`gpt-4o\`, \`gpt-4o-2024-08-06\` | Deprecated | \`gpt-6-luna\` | Oct 14, 2026 |
| **Jan 14, 2027** | \`gpt-4o-mini\` | Deprecated | \`gpt-6-luna\` | Oct 14, 2026 |
| **Jun 1, 2027** | \`gpt-live-1\` | Deprecated | \`gpt-live-1.1\` | Dec 1, 2026 |

| Shutdown date | Affected feature or endpoint | Status |
| ------------- | ---------------------------- | ------ |
| **Feb 26, 2027** | \`/v1/audio/translations\` | Deprecated |

| Shutdown date | Affected model or feature | Listed replacement | Notice date |
| ------------- | ------------------------- | ------------------ | ----------- |
| **Oct 23, 2026** | \`gpt-4o-2024-05-13\` | \`gpt-5.6-sol\` | Apr 22, 2026 |
| **Oct 28, 2024** | New fine-tuning training on \`babbage-002\` | \`gpt-4o-mini\` | Aug 29, 2024 |
| **Aug 26, 2026** | Assistants API | Responses API | Aug 20, 2025 |
`;

const ANTHROPIC_PAGE = `
| API model name | Current state | Deprecated | Tentative retirement date |
| :---- | :---- | :---- | :---- |
| claude-mythos-preview | Deprecated | June 9, 2026 | To be announced |
| claude-opus-4-5-20251101 | Deprecated | November 23, 2026 | January 22, 2027 |
| claude-sonnet-5 | Active | N/A | Not sooner than June 30, 2027 |
| claude-haiku-4-5-20251001 | Active | N/A | Not sooner than October 15, 2026 |

| Retirement date | Deprecated model | Recommended replacement |
| ----- | ----- | ----- |
| January 22, 2027 | \`claude-opus-4-5-20251101\` | \`claude-opus-5-6\` or \`claude-opus-5-5\` |

| Parameter | Status | Recommended replacement |
| ----- | ----- | ----- |
| \`temperature\` | Removed | None |
`;

const googleRow = (cells: string[], tag = 'td') =>
  `<tr>\n${cells.map(cell => `<${tag}>\n\n${cell}\n\n</${tag}>`).join('\n')}\n</tr>`;
const GOOGLE_PAGE = `<table>
<thead>
${googleRow(['Model', 'Release date', 'Shutdown date', 'Recommended replacement'], 'th')}
</thead>
<tbody>
${googleRow(['`gemini-3.5-flash-lite`', 'July 21, 2026', 'No shutdown date announced', ''], 'th')}
${googleRow(['`gemini-3-flash-preview`', 'December 17, 2025', 'No shutdown date announced', '`gemini-3.6-flash`'])}
${googleRow(['`gemini-3.1-flash-lite`', 'May 7, 2026', 'May 7, 2027', '`gemini-3.5-flash-lite`'])}
${googleRow(['`gemini-2.5-flash`', 'June 17, 2025', 'December 1, 2026', '`gemini-3.5-flash-lite` (`gemini-2.5-flash` is deprecated.)'])}
${googleRow(['[`genie-4`](/docs/models/genie-4)', 'August 2026', 'N/A', ''])}
</tbody>
</table>`;

const TODAY = '2026-12-21';

const SCHEDULES: RetirementSchedule[] = [
  { provider: 'openai', entries: parseRetirementPage(OPENAI_PAGE) },
  { provider: 'anthropic', entries: parseRetirementPage(ANTHROPIC_PAGE) },
  { provider: 'google', entries: parseRetirementPage(GOOGLE_PAGE) },
];

const model = (provider: CheckedModel['provider'], modelId: string): CheckedModel => ({
  provider,
  modelId,
  usedBy: ['Test slot'],
});

function check(checked: CheckedModel, today = TODAY, catalogs: ProviderCatalog[] = []) {
  return buildReport([checked], SCHEDULES, catalogs, today).models[0];
}

describe('reading retirement pages', () => {
  it.each([
    ['Jan 14, 2027', '2027-01-14'],
    ['January 22, 2027', '2027-01-22'],
    ['Not sooner than October 5, 2026', '2026-10-05'],
    ['August 2026', '2026-08-01'],
    ['2027-01-14', '2027-01-14'],
    ['No shutdown date announced', null],
  ])('reads %s', (text, expected) => {
    expect(parsePublishedDate(text)).toBe(expected);
  });

  it('reads several IDs from one row and skips rows about features', () => {
    const ids = parseRetirementPage(OPENAI_PAGE).map(entry => entry.modelId);
    expect(ids).toEqual(['gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-mini', 'gpt-live-1', 'gpt-4o-2024-05-13']);
  });

  it('reads IDs written without code formatting', () => {
    const entry = findRetirement('anthropic', parseRetirementPage(ANTHROPIC_PAGE), 'claude-sonnet-5');
    expect(entry).toMatchObject({ retiresOn: null, notBefore: '2027-06-30' });
  });

  it('refuses a page whose date column was renamed', () => {
    expect(() => parseRetirementPage(OPENAI_PAGE.replace('| Shutdown date    |', '| Sunset |'))).toThrow(
      'unrecognised table columns'
    );
  });

  it('refuses a page with no model list', () => {
    expect(() => parseRetirementPage('# Page moved')).toThrow('expected a list of models');
  });

  it('reports a page it cannot fetch as unavailable after retrying', async () => {
    const originalFetch = global.fetch;
    const fetchMock = jest.fn().mockResolvedValue({ ok: false, status: 503 });
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      const schedule = await getRetirementSchedule('openai', 0);
      expect(schedule).toEqual({ provider: 'openai', entries: null, unavailableReason: 'HTTP 503' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('judging a model', () => {
  it('warns about gpt-4o and names its replacement', () => {
    expect(check(model('openai', 'gpt-4o'))).toMatchObject({
      status: 'retiring',
      retiresOn: '2027-01-14',
      daysLeft: 24,
      replacements: ['gpt-6-luna'],
    });
  });

  it('starts warning 90 days ahead, well before the 60-day goal', () => {
    expect(check(model('openai', 'gpt-4o'), '2026-10-15').status).toBe('watch');
    expect(check(model('openai', 'gpt-4o'), '2026-10-16').status).toBe('retiring');
  });

  it('calls a model past its date retired even while it is still listed as served', () => {
    const catalog: ProviderCatalog = {
      provider: 'google',
      models: [{ id: 'gemini-2.5-flash', recommended: true }],
      fetchedAt: '',
    };
    expect(check(model('google', 'gemini-2.5-flash'), TODAY, [catalog]).status).toBe('retired');
  });

  it('calls an unlisted model retired only when the live list was read', () => {
    const catalog: ProviderCatalog = { provider: 'openai', models: [], fetchedAt: '' };
    expect(check(model('openai', 'gpt-6-luna'), TODAY, [catalog]).status).toBe('retired');
    expect(check(model('openai', 'gpt-6-luna'), TODAY, [{ ...catalog, models: null }]).status).toBe('ok');
  });

  it('matches an undated Claude alias to its dated model, but not an OpenAI snapshot to its family', () => {
    expect(check(model('anthropic', 'claude-opus-4-5')).retiresOn).toBe('2027-01-22');
    expect(check(model('openai', 'gpt-4o')).retiresOn).not.toBe('2026-10-23');
  });

  it('warns about a deprecated model that has no date yet', () => {
    expect(check(model('anthropic', 'claude-mythos-preview')).status).toBe('retiring');
  });

  it('does not stay quiet about a model a complete page leaves out', () => {
    expect(check(model('google', 'gemini-unheard-of')).status).toBe('unknown');
    expect(check(model('openai', 'gpt-unheard-of')).status).toBe('ok');
  });

  it('does not stay quiet about a date it cannot read', () => {
    const [entry] = parseRetirementPage(GOOGLE_PAGE.replace('December 1, 2026', 'Early next year')).filter(
      candidate => candidate.modelId === 'gemini-2.5-flash'
    );
    expect(assessRetirement(entry.modelId, entry, false, null, TODAY).status).toBe('unknown');
  });

  it('only watches early signs', () => {
    expect(check(model('anthropic', 'claude-haiku-4-5-20251001')).status).toBe('watch');
    expect(check(model('google', 'gemini-3-flash-preview')).status).toBe('watch');
    expect(check(model('google', 'gemini-3.1-flash-lite')).status).toBe('watch');
    expect(check(model('anthropic', 'claude-sonnet-5')).status).toBe('ok');
    expect(check(model('google', 'gemini-3.5-flash-lite')).status).toBe('ok');
  });
});

describe('the GitHub issue', () => {
  const reportFor = (...checked: CheckedModel[]) => buildReport(checked, SCHEDULES, [], TODAY);
  const retiring = reportFor(model('openai', 'gpt-4o'));
  const clean = reportFor(model('openai', 'gpt-6-luna'));

  function fakeGitHub(issues: Issue[] = []) {
    const calls: string[] = [];
    const api: IssueApi = {
      list: async () => issues,
      create: async ({ body }) => {
        calls.push('create');
        issues.push({ number: 100, state: 'open', body, user: { login: ISSUE_AUTHOR } });
        return { number: 100 };
      },
      update: async (number, change) => {
        calls.push(`update ${number} ${change.state ?? 'body'}`);
        Object.assign(issues.find(issue => issue.number === number)!, change);
      },
      comment: async number => { calls.push(`comment ${number}`); },
    };
    return { issues, calls, api };
  }

  it('opens one issue, then updates it quietly each week and closes it when fixed', async () => {
    const github = fakeGitHub();
    await syncIssue(retiring, github.api);
    await syncIssue({ ...retiring, today: '2026-12-22' }, github.api);
    expect(github.calls).toEqual(['create', 'update 100 body']);
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0].body).toContain('Last checked 2026-12-22');

    await syncIssue(clean, github.api);
    expect(github.calls.slice(2)).toEqual(['comment 100', 'update 100 closed']);
  });

  it('comments when something new is found', async () => {
    const github = fakeGitHub();
    await syncIssue(retiring, github.api);
    await syncIssue(reportFor(model('openai', 'gpt-4o'), model('google', 'gemini-2.5-flash')), github.api);
    expect(github.calls).toEqual(['create', 'update 100 body', 'comment 100']);
  });

  it('comments again when a known date enters its last month', async () => {
    const github = fakeGitHub();
    const on = (today: string) => buildReport([model('openai', 'gpt-4o')], SCHEDULES, [], today);
    await syncIssue(on('2026-12-01'), github.api);
    await syncIssue(on('2026-12-08'), github.api);
    await syncIssue(on('2026-12-15'), github.api);
    expect(github.calls).toEqual(['create', 'update 100 body', 'update 100 body', 'comment 100']);
  });

  it('reopens the same issue rather than opening another', async () => {
    const github = fakeGitHub([
      { number: 7, state: 'closed', state_reason: 'completed', body: issueBody(retiring), user: { login: ISSUE_AUTHOR } },
    ]);
    await syncIssue(retiring, github.api);
    expect(github.calls).toEqual(['update 7 open', 'comment 7']);
  });

  it('respects a dismissal until the findings change', async () => {
    const github = fakeGitHub([
      { number: 7, state: 'closed', state_reason: 'not_planned', body: issueBody(retiring), user: { login: ISSUE_AUTHOR } },
    ]);
    await syncIssue(retiring, github.api);
    expect(github.calls).toEqual([]);
    await syncIssue(reportFor(model('google', 'gemini-2.5-flash')), github.api);
    expect(github.calls).toEqual(['update 7 open', 'comment 7']);
  });

  it('ignores an issue somebody else opened with the same text', async () => {
    const github = fakeGitHub([
      { number: 7, state: 'open', body: issueBody(retiring), user: { login: 'someone' } },
    ]);
    await syncIssue(retiring, github.api);
    expect(github.calls).toEqual(['create']);
  });

  it('opens an issue when a retirement page cannot be read', async () => {
    const report = buildReport(
      [model('openai', 'gpt-6-luna')],
      [{ provider: 'openai', entries: null, unavailableReason: 'HTTP 403 secret-looking detail' }],
      [],
      TODAY
    );
    const github = fakeGitHub();
    await syncIssue(report, github.api);
    expect(github.calls).toEqual(['create']);
    expect(github.issues[0].body).toContain('Could not check');
    expect(github.issues[0].body).not.toContain('secret-looking');
  });

  it('does nothing when there is nothing to report', async () => {
    const github = fakeGitHub();
    await syncIssue(clean, github.api);
    expect(github.calls).toEqual([]);
  });
});
