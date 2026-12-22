/**
 * What the weekly model check found, and the one GitHub issue it keeps.
 *
 * The repository is public, so the issue carries only what the source already
 * shows (slot names and shipped defaults), published dates and model IDs. Page
 * text and API error messages stay out of it.
 */

import { createHash } from 'node:crypto';
import { MODEL_PROVIDERS, type ModelProvider } from '../../src/openai/model-config';
import {
  assessRetirement,
  findRetirement,
  RETIREMENT_PAGES,
  type RetirementAssessment,
  type RetirementSchedule,
} from '../../src/openai/model-retirements';
import { verifyAgainstCatalog, type ProviderCatalog } from '../../src/openai/model-catalog';

export interface CheckedModel {
  provider: ModelProvider;
  modelId: string;
  /** Labels of the slots that ship this model. */
  usedBy: string[];
}

export interface ModelFinding extends CheckedModel, RetirementAssessment {}

export interface RetirementReport {
  today: string;
  models: ModelFinding[];
  /** Providers whose retirement page could not be read: no advance warning. */
  blind: ModelProvider[];
}

export function buildReport(
  checked: CheckedModel[],
  schedules: RetirementSchedule[],
  catalogs: ProviderCatalog[],
  today: string
): RetirementReport {
  const models = checked.map(model => {
    const schedule = schedules.find(candidate => candidate.provider === model.provider);
    const catalog = catalogs.find(candidate => candidate.provider === model.provider);
    const entry = schedule?.entries
      ? findRetirement(model.provider, schedule.entries, model.modelId)
      : null;
    const missing =
      Boolean(schedule?.entries) && !entry && RETIREMENT_PAGES[model.provider].listsEveryModel;
    const live = catalog ? verifyAgainstCatalog(catalog, model.modelId).status : 'unverified';
    const served = live === 'unverified' ? null : live === 'served';
    return { ...model, ...assessRetirement(model.modelId, entry, missing, served, today) };
  });
  const providers = new Set(checked.map(model => model.provider));
  return {
    today,
    models,
    blind: schedules
      .filter(schedule => !schedule.entries && providers.has(schedule.provider))
      .map(schedule => schedule.provider),
  };
}

export function needsAction(report: RetirementReport): ModelFinding[] {
  return report.models.filter(model => model.status !== 'ok' && model.status !== 'watch');
}

const URGENT_DAYS = 30;

/**
 * Identifies what the issue is about, so a repeat of last week updates it
 * quietly and a change is announced. Days left are deliberately not in it, but
 * crossing into the last month is.
 */
export function fingerprint(report: RetirementReport): string {
  const parts = needsAction(report).map(model => {
    const urgent = model.daysLeft !== null && model.daysLeft <= URGENT_DAYS;
    return [model.provider, model.modelId, model.status, model.retiresOn, urgent].join(' ');
  });
  parts.push(...report.blind.map(provider => `${provider} unreadable`));
  return createHash('sha256').update(parts.sort().join('\n')).digest('hex').slice(0, 16);
}

function timeLeft(model: ModelFinding): string {
  if (model.status === 'retired') return 'now';
  return model.daysLeft === null ? 'unknown' : `${model.daysLeft} days`;
}

function modelTable(models: ModelFinding[]): string {
  const code = (id: string) => `\`${id}\``;
  return [
    '| Model | Used by | Time left | Why | Suggested by the provider |',
    '| --- | --- | --- | --- | --- |',
    ...models.map(model =>
      `| ${code(model.modelId)} | ${model.usedBy.join(', ')} | ${timeLeft(model)} | ${model.detail} | ` +
      `${model.replacements.map(code).join(', ') || '—'} |`
    ),
  ].join('\n');
}

export function findingsMarkdown(report: RetirementReport): string {
  const action = needsAction(report);
  const sections: string[] = [];
  if (action.length > 0) sections.push(modelTable(action));
  if (report.blind.length > 0) {
    const pages = report.blind
      .map(provider => `[${MODEL_PROVIDERS[provider].label}](${RETIREMENT_PAGES[provider].url})`)
      .join(', ');
    sections.push(
      `**Could not check:** ${pages}. The retirement page could not be read or has changed layout, ` +
      'so a retirement announced there would be missed. Any earlier warning about these models still ' +
      'stands. If this repeats next week, update the parser in `src/openai/model-retirements.ts`.'
    );
  }
  return sections.join('\n\n');
}

export const ISSUE_TITLE = 'AI models need attention: retiring or could not be checked';
const MARKER = 'model-retirement-check';

export function issueBody(report: RetirementReport): string {
  const watch = report.models.filter(model => model.status === 'watch');
  const sources = [...new Set(report.models.map(model => model.provider))]
    .map(provider => `[${MODEL_PROVIDERS[provider].label}](${RETIREMENT_PAGES[provider].url})`)
    .join(', ');
  return [
    `<!-- ${MARKER} fingerprint=${fingerprint(report)} -->`,
    findingsMarkdown(report),
    ...(watch.length > 0
      ? [`<details><summary>Worth watching (${watch.length})</summary>\n\n${modelTable(watch)}\n\n</details>`]
      : []),
    'To fix: change `shippedDefault` in `src/openai/model-config.ts`, checking that the new model accepts ' +
      "the slot's settings. This covers shipped defaults only. A model chosen in the admin panel or an " +
      'environment variable is not visible here, so check **Models in use** in the admin panel too.',
    `Last checked ${report.today}. Dates: ${sources}. The weekly check updates this issue and closes it ` +
      'when nothing is left. Closing it as "not planned" keeps it closed until something changes.',
  ].join('\n\n');
}

export interface Issue {
  number: number;
  state: string;
  state_reason?: string | null;
  body?: string | null;
  user?: { login?: string } | null;
  pull_request?: unknown;
}

export interface IssueApi {
  list(): Promise<Issue[]>;
  create(issue: { title: string; body: string }): Promise<{ number: number }>;
  update(number: number, change: Record<string, string>): Promise<void>;
  comment(number: number, body: string): Promise<void>;
}

/** Anyone can open an issue here, so only one the workflow itself wrote counts. */
export const ISSUE_AUTHOR = 'github-actions[bot]';

/** Open, update, reopen or close the single issue. Returns what was done. */
export async function syncIssue(report: RetirementReport, api: IssueApi): Promise<string> {
  const ours = (await api.list())
    .filter(issue =>
      !issue.pull_request
      && issue.user?.login === ISSUE_AUTHOR
      && (issue.body ?? '').startsWith(`<!-- ${MARKER} `))
    .sort((a, b) => b.number - a.number);
  const issue = ours.find(candidate => candidate.state === 'open') ?? ours[0];
  const hasFindings = needsAction(report).length > 0 || report.blind.length > 0;

  if (!hasFindings) {
    if (issue?.state !== 'open') return 'nothing to report';
    await api.comment(issue.number, `Checked ${report.today}: nothing left to replace.`);
    await api.update(issue.number, { state: 'closed', state_reason: 'completed' });
    return `closed issue ${issue.number}`;
  }

  const body = issueBody(report);
  if (!issue) {
    const created = await api.create({ title: ISSUE_TITLE, body });
    return `opened issue ${created.number}`;
  }

  const changed = !(issue.body ?? '').includes(`fingerprint=${fingerprint(report)} `);
  if (issue.state !== 'open' && issue.state_reason === 'not_planned' && !changed) {
    return `issue ${issue.number} was dismissed and nothing has changed`;
  }

  const reopened = issue.state !== 'open';
  await api.update(issue.number, { body, ...(reopened ? { state: 'open' } : {}) });
  // Editing a body notifies nobody, so news is also a comment.
  if (changed || reopened) await api.comment(issue.number, findingsMarkdown(report));
  return `${reopened ? 'reopened' : 'updated'} issue ${issue.number}`;
}
