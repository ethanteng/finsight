/**
 * Published model retirement dates.
 *
 * `model-catalog.ts` answers "is this model served right now", which only turns
 * false once the model is already gone. Each provider also publishes the dates
 * ahead of time, so this reads those pages and says how long a model has left.
 *
 * All three publish a Markdown copy of the page, which is what is parsed. The
 * parser finds columns by header and refuses a page it does not recognise:
 * a page that changed shape must read as "could not check", never as "nothing
 * is retiring".
 */

import type { ModelProvider } from './model-config';

export interface RetirementPage {
  /** The page to show a person. */
  url: string;
  /** The Markdown copy that is parsed. */
  markdownUrl: string;
  /** Whether current models are listed too, or only the ones being retired. */
  listsEveryModel: boolean;
}

export const RETIREMENT_PAGES: Record<ModelProvider, RetirementPage> = {
  anthropic: {
    url: 'https://platform.claude.com/docs/en/about-claude/model-deprecations',
    markdownUrl: 'https://platform.claude.com/docs/en/about-claude/model-deprecations.md',
    listsEveryModel: true,
  },
  openai: {
    url: 'https://developers.openai.com/api/docs/deprecations',
    markdownUrl: 'https://developers.openai.com/api/docs/deprecations.md',
    listsEveryModel: false,
  },
  google: {
    url: 'https://aistudio.google.com/docs/deprecations',
    markdownUrl: 'https://aistudio.google.com/docs/deprecations.md',
    listsEveryModel: true,
  },
};

export interface RetirementEntry {
  modelId: string;
  /** Announced shutdown date (YYYY-MM-DD), or null when none is announced. */
  retiresOn: string | null;
  /** "Not sooner than" date (YYYY-MM-DD): a floor, not an announcement. */
  notBefore: string | null;
  /** The provider calls the model deprecated or retired. */
  deprecated: boolean;
  /** The date cell held something this parser does not understand. */
  dateUnclear: boolean;
  /** Model IDs the provider suggests instead. */
  replacements: string[];
}

export interface RetirementSchedule {
  provider: ModelProvider;
  /** Null when the page could not be read or no longer has the expected shape. */
  entries: RetirementEntry[] | null;
  unavailableReason?: string;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Read "Jan 14, 2027", "January 22, 2027", "August 2026" or "2027-01-14" from a cell. */
export function parsePublishedDate(text: string): string | null {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text);
  if (iso) return iso[1];

  const written = /\b([A-Z][a-z]{2,8})\.?\s+(?:(\d{1,2})(?:st|nd|rd|th)?,?\s+)?(\d{4})\b/.exec(text);
  if (!written) return null;
  const month = MONTHS.indexOf(written[1].slice(0, 3).toLowerCase());
  if (month < 0) return null;
  // A month with no day is read as its first day, the earliest it could mean.
  const day = written[2] ?? '1';
  return `${written[3]}-${String(month + 1).padStart(2, '0')}-${day.padStart(2, '0')}`;
}

const NOT_BEFORE = /\b(?:not|no)\s+(?:sooner|earlier|before)\b/i;
const NO_DATE = /^(?:|-+|—|n\/a|none|tba|tbd|to be (?:announced|determined)|no (?:shutdown|retirement) date.*)$/i;

/** Model IDs are the only page text carried forward, so nothing else can reach an issue. */
function modelIdsIn(cell: string): string[] {
  return Array.from(cell.matchAll(/`([A-Za-z0-9][A-Za-z0-9._:-]*)`/g), match => match[1]);
}

/** Every table on the page as rows of cell text, header row first. */
function tablesIn(markdown: string): string[][][] {
  const tables: string[][][] = [];

  for (const [table] of markdown.matchAll(/<table[\s\S]*?<\/table>/gi)) {
    tables.push(
      Array.from(table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi), ([, row]) =>
        Array.from(row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi), ([, cell]) =>
          cell.replace(/\s+/g, ' ').trim()
        )
      )
    );
  }

  let current: string[][] | null = null;
  for (const line of markdown.split('\n')) {
    if (!/^\s*\|.*\|\s*$/.test(line)) {
      current = null;
      continue;
    }
    if (!current) {
      current = [];
      tables.push(current);
    }
    const cells = line.trim().slice(1, -1).split('|').map(cell => cell.trim());
    if (!cells.every(cell => /^:?-+:?$/.test(cell))) current.push(cells);
  }

  return tables;
}

/** A real page lists dozens of models; fewer means something else was served. */
const MIN_ENTRIES = 5;

/** Parse a provider's page. Throws when the page is not in a shape this understands. */
export function parseRetirementPage(markdown: string): RetirementEntry[] {
  const entries: RetirementEntry[] = [];

  for (const [header = [], ...rows] of tablesIn(markdown)) {
    const column = (pattern: RegExp) => header.findIndex(cell => pattern.test(cell));
    const modelColumn = column(/\bmodel\b/i);
    const dateColumn = column(/\b(?:shutdown|retirement) date\b/i);
    const stateColumn = column(/\b(?:status|state)\b/i);
    const replacementColumn = column(/\breplacement\b/i);

    if (modelColumn < 0 || dateColumn < 0) {
      // Tables about endpoints, agents and parameters are skipped. A table that
      // has one of the two columns and might have renamed the other is not.
      const looksRenamed =
        modelColumn >= 0
          ? column(/date|shut|retire|sunset|end of life/i) >= 0
          : dateColumn >= 0 && column(/\b(?:feature|endpoint|agent)\b/i) < 0;
      if (looksRenamed) throw new Error(`unrecognised table columns: ${header.join(', ')}`);
      continue;
    }

    for (const row of rows) {
      const modelCell = (row[modelColumn] ?? '').replace(/<a\s[^>]*><\/a>/gi, '').trim();
      // Anthropic's status table writes IDs bare; everywhere else they are code.
      // "New fine-tuning training on `babbage-002`" is about a feature, not the
      // model, so a row counts only when it opens with the model's own ID.
      const bareId = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(modelCell);
      if (!bareId && !/^\[?`/.test(modelCell)) continue;

      const dateCell = (row[dateColumn] ?? '').replace(/\*/g, '').trim();
      const date = parsePublishedDate(dateCell);
      const isFloor = NOT_BEFORE.test(dateCell);
      const entry = {
        retiresOn: isFloor ? null : date,
        notBefore: isFloor ? date : null,
        deprecated: /deprecated|retired|shut\s?down/i.test(stateColumn < 0 ? '' : row[stateColumn] ?? ''),
        dateUnclear: !date && !NO_DATE.test(dateCell),
        // Google explains the replacement in brackets after it, naming the old model again.
        replacements: modelIdsIn((row[replacementColumn] ?? '').split(' (')[0]),
      };
      for (const modelId of bareId ? [modelCell] : modelIdsIn(modelCell)) entries.push({ modelId, ...entry });
    }
  }

  if (entries.length < MIN_ENTRIES || !entries.some(entry => entry.retiresOn)) {
    throw new Error(`expected a list of models with retirement dates, found ${entries.length} models`);
  }
  return entries;
}

const REQUEST_TIMEOUT_MS = 20_000;
const ATTEMPTS = 3;

export async function getRetirementSchedule(
  provider: ModelProvider,
  retryDelayMs = 5_000
): Promise<RetirementSchedule> {
  let reason = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    if (attempt > 1) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    try {
      const response = await fetch(RETIREMENT_PAGES[provider].markdownUrl, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return { provider, entries: parseRetirementPage(await response.text()) };
    } catch (error) {
      reason = error instanceof Error ? error.message : 'unknown error';
    }
  }
  return { provider, entries: null, unavailableReason: reason };
}

/**
 * The published entry for a model, or null when the page does not list it.
 * Null is normal only where the page lists nothing but retiring models.
 *
 * A model can be in more than one table; the row that says most about its end
 * wins, and the earliest date if they disagree.
 */
export function findRetirement(
  provider: ModelProvider,
  entries: RetirementEntry[],
  modelId: string
): RetirementEntry | null {
  let matches = entries.filter(entry => entry.modelId === modelId);
  if (matches.length === 0 && provider === 'anthropic') {
    // Anthropic retires an undated alias with the dated model it points to.
    // OpenAI does not: gpt-4o-2024-05-13 went months before gpt-4o.
    matches = entries.filter(entry => entry.modelId.replace(/-\d{8}$/, '') === modelId);
  }
  const rank = (entry: RetirementEntry) =>
    entry.retiresOn ?? (entry.deprecated || entry.dateUnclear ? '9998' : '9999');
  return [...matches].sort((a, b) => rank(a).localeCompare(rank(b)))[0] ?? null;
}

/**
 * How far ahead a published date becomes something to act on. The goal is 60
 * days' warning; the extra month covers the gap between weekly runs and leaves
 * time to test a replacement.
 */
export const WARN_WITHIN_DAYS = 90;

export type RetirementStatus =
  /** Past its published date, or missing from the provider's live model list. */
  | 'retired'
  /** Dated within the warning window, or deprecated with no date yet. */
  | 'retiring'
  /** The page was read but says nothing usable about this model. */
  | 'unknown'
  /** Nothing to do yet, but a sign that a date may follow. */
  | 'watch'
  | 'ok';

export interface RetirementAssessment {
  status: RetirementStatus;
  detail: string;
  retiresOn: string | null;
  daysLeft: number | null;
  replacements: string[];
}

const DAY_MS = 86_400_000;

function daysUntil(date: string, today: string): number {
  return Math.round((Date.parse(date) - Date.parse(today)) / DAY_MS);
}

/**
 * Judge one model.
 *
 * @param entry its published row, or null when it is not listed
 * @param missing the page was read and should have listed this model, but did not
 * @param served whether the provider's live list has it; null when not checked
 * @param today YYYY-MM-DD
 */
export function assessRetirement(
  modelId: string,
  entry: RetirementEntry | null,
  missing: boolean,
  served: boolean | null,
  today: string
): RetirementAssessment {
  const retiresOn = entry?.retiresOn ?? null;
  const daysLeft = retiresOn ? daysUntil(retiresOn, today) : null;
  const result = (status: RetirementStatus, detail: string): RetirementAssessment => ({
    status,
    detail,
    retiresOn,
    daysLeft,
    replacements: entry?.replacements ?? [],
  });

  if (daysLeft !== null && daysLeft <= 0) {
    return result('retired', `The published shutdown date, ${retiresOn}, has passed.`);
  }
  if (served === false) {
    return result('retired', "Not in the provider's live model list.");
  }
  if (daysLeft !== null) {
    return result(daysLeft <= WARN_WITHIN_DAYS ? 'retiring' : 'watch', `Shuts down on ${retiresOn}.`);
  }
  if (missing) {
    return result('unknown', "Not on the provider's retirement page, which should list every model.");
  }
  if (entry?.dateUnclear) {
    return result('unknown', 'The provider published a retirement date this check could not read.');
  }
  if (entry?.deprecated) {
    return result('retiring', 'Deprecated, with no shutdown date published yet.');
  }

  const signs: string[] = [];
  if (entry?.notBefore && daysUntil(entry.notBefore, today) <= WARN_WITHIN_DAYS) {
    signs.push(`the provider only promised to keep it until ${entry.notBefore}`);
  }
  if (entry?.replacements.length) signs.push('the provider already names a replacement');
  if (/preview|experimental|-exp\b/i.test(modelId)) {
    signs.push('preview models can be retired at short notice');
  }
  return signs.length > 0
    ? result('watch', `No shutdown date announced, but ${signs.join('; ')}.`)
    : result('ok', 'No retirement announced.');
}
