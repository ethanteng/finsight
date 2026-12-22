/**
 * Warn, through one GitHub issue, when a shipped AI model is about to retire.
 *
 * Checks every default in MODEL_SLOTS two ways: against the retirement dates
 * the provider publishes, which is the advance warning, and against the
 * provider's live model list, which catches a model that is already gone.
 *
 *   npx ts-node scripts/check-model-retirements.ts               # print only
 *   npx ts-node scripts/check-model-retirements.ts --model openai:gpt-4o
 *   npx ts-node scripts/check-model-retirements.ts --sync-issue  # the workflow
 *
 * `--model provider:id` checks that model instead of the shipped ones and can
 * be repeated. It never touches the issue.
 *
 * Environment:
 *   ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_AI_API_KEY
 *                       Optional. A provider without one skips the live-list
 *                       check; its published dates are still read.
 *   GITHUB_TOKEN, GITHUB_REPOSITORY
 *                       Required with --sync-issue; Actions provides both.
 */

import { MODEL_PROVIDERS, MODEL_SLOTS, type ModelProvider } from '../src/openai/model-config';
import { getAllProviderCatalogs } from '../src/openai/model-catalog';
import { getRetirementSchedule } from '../src/openai/model-retirements';
import {
  buildReport,
  issueBody,
  needsAction,
  syncIssue,
  type CheckedModel,
  type Issue,
  type IssueApi,
} from './lib/model-retirement-report';

/** Shipped defaults, not resolved ones: an env var on this machine says nothing about the code. */
function shippedModels(): CheckedModel[] {
  const byModel = new Map<string, CheckedModel>();
  for (const slot of MODEL_SLOTS) {
    const key = `${slot.provider}:${slot.shippedDefault}`;
    const model = byModel.get(key)
      ?? { provider: slot.provider, modelId: slot.shippedDefault, usedBy: [] };
    model.usedBy.push(slot.label);
    byModel.set(key, model);
  }
  return [...byModel.values()];
}

function requestedModels(args: string[]): CheckedModel[] {
  return args.flatMap((arg, index) => {
    if (arg !== '--model') return [];
    const [provider, modelId] = (args[index + 1] ?? '').split(':');
    if (!Object.keys(MODEL_PROVIDERS).includes(provider) || !modelId) {
      throw new Error('--model takes provider:id, for example openai:gpt-4o');
    }
    return [{ provider: provider as ModelProvider, modelId, usedBy: ['--model'] }];
  });
}

function githubIssues(token: string, repository: string): IssueApi {
  const call = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(`https://api.github.com/repos/${repository}/issues${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${method} issues${path}`);
    return response.json();
  };
  return {
    list: async () => {
      const issues: Issue[] = [];
      // `creator` keeps this to the bot's own issues rather than every PR here.
      for (let page = 1; ; page += 1) {
        const batch = (await call(
          'GET',
          `?state=all&creator=${encodeURIComponent('github-actions[bot]')}&per_page=100&page=${page}`
        )) as Issue[];
        issues.push(...batch);
        if (batch.length < 100) return issues;
      }
    },
    create: async issue => (await call('POST', '', issue)) as { number: number },
    update: async (number, change) => { await call('PATCH', `/${number}`, change); },
    comment: async (number, body) => { await call('POST', `/${number}/comments`, { body }); },
  };
}

(async () => {
  const args = process.argv.slice(2);
  const requested = requestedModels(args);
  const sync = args.includes('--sync-issue');
  if (sync && requested.length > 0) throw new Error('--model cannot be combined with --sync-issue');
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository } = process.env;
  if (sync && (!token || !repository)) {
    throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY must be set with --sync-issue');
  }

  const checked = requested.length > 0 ? requested : shippedModels();
  const providers = [...new Set(checked.map(model => model.provider))];
  const [schedules, catalogs] = await Promise.all([
    Promise.all(providers.map(provider => getRetirementSchedule(provider))),
    getAllProviderCatalogs(),
  ]);
  const report = buildReport(checked, schedules, catalogs, new Date().toISOString().slice(0, 10));

  for (const model of report.models) {
    console.log(`${model.status.padEnd(9)} ${model.provider}:${model.modelId} (${model.usedBy.join(', ')})`);
    if (model.status !== 'ok') console.log(`          ${model.detail}`);
  }
  // The reasons are logged here rather than put in the public issue.
  for (const schedule of schedules) {
    if (!schedule.entries) console.log(`\nNo published dates for ${schedule.provider}: ${schedule.unavailableReason}`);
  }
  for (const catalog of catalogs) {
    if (!catalog.models && providers.includes(catalog.provider)) {
      console.log(`\nLive list not checked for ${catalog.provider}: ${catalog.unavailableReason}`);
    }
  }
  console.log(`\n${report.models.length} models — ${needsAction(report).length} need action, ${report.blind.length} providers unreadable`);

  if (sync) {
    console.log(await syncIssue(report, githubIssues(token as string, repository as string)));
  } else if (needsAction(report).length > 0 || report.blind.length > 0) {
    console.log(`\nThe issue would read:\n\n${issueBody(report)}`);
  }
})().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
