/**
 * The Ask Linc response contract in the form OpenAI's strict mode accepts.
 *
 * Strict structured output supports only objects whose keys are all listed, so
 * it rejects the contract's `key_numbers` map (metric name to number) with a
 * 400 before the model runs. On the wire the map is an array whose entries each
 * carry their name; `restoreKeyNumberMap` turns it back, so nothing past the
 * OpenAI client sees the array.
 */

import { ASK_LINC_RESPONSE_JSON_SCHEMA } from './structured-response';

const { key_numbers: keyNumbersMap, summary, insights, suggested_actions } =
  ASK_LINC_RESPONSE_JSON_SCHEMA.properties;
const keyNumber = keyNumbersMap.additionalProperties;

export const OPENAI_STRICT_RESPONSE_JSON_SCHEMA = {
  ...ASK_LINC_RESPONSE_JSON_SCHEMA,
  // Listed in the contract's order: strict mode emits keys in schema order.
  properties: {
    summary,
    key_numbers: {
      type: 'array',
      // The shared prompt shows the map form; this tells the model how it maps.
      description:
        'The key_numbers object as a list: one entry per metric, with the metric_name key given as "name". Use each name once.',
      items: {
        ...keyNumber,
        properties: {
          name: { type: 'string', description: 'The metric_name key, in snake_case.' },
          ...keyNumber.properties,
        },
        required: ['name', ...keyNumber.required],
      },
    },
    insights,
    suggested_actions,
  },
} as const;

/** Locate the array's end and the last separator between its entries. */
function arrayBounds(text: string, start: number): { end: number; lastSeparator: number } {
  let depth = 0;
  let inString = false;
  let lastSeparator = start + 1;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return { end: i + 1, lastSeparator };
    } else if (ch === ',' && depth === 1) lastSeparator = i;
  }
  return { end: -1, lastSeparator };
}

function parseArray(text: string): unknown[] | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Recover complete entries without guessing any of a partially written value. */
function recoverTruncatedArray(text: string, start: number, lastSeparator: number): unknown[] | undefined {
  const partial = text.slice(start);
  const completeEntries = parseArray(partial + ']');
  if (completeEntries) return completeEntries;

  // The last entry may have all its fields and be missing only its closing
  // brace. Require the full metric so a cut-off numeric token cannot be used.
  const closed = partial.trimEnd().endsWith('"') ? parseArray(partial + '}]') : undefined;
  const last = closed?.[closed.length - 1] as Record<string, unknown> | undefined;
  if (last && typeof last.name === 'string' && typeof last.value === 'number'
    && typeof last.unit === 'string' && typeof last.provenance === 'string') {
    return closed;
  }

  // Otherwise keep the prefix before the incomplete entry (possibly empty).
  return parseArray(text.slice(start, lastSeparator) + ']');
}

/**
 * Named entries as the map. The first use of a name wins, as it does when the
 * parser repairs repeated keys; an entry without a usable name is dropped,
 * since the name is what the user reads beside the number. Values are passed
 * through for the parser to judge as it judges Claude's.
 */
function toKeyNumberMap(entries: unknown[]): Record<string, unknown> {
  const byName = new Map<string, unknown>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { name, ...metric } = entry as Record<string, unknown>;
    const key = typeof name === 'string' ? name.trim() : '';
    if (key && !byName.has(key)) byName.set(key, metric);
  }
  return Object.fromEntries(byName);
}

/**
 * Rewrite the `key_numbers` array in a strict-mode reply as the contract's map.
 *
 * Works on the array's own span rather than the parsed reply, so an answer cut
 * off after it still reaches the parser's recovery with its numbers. If it is
 * cut off inside the array, retain complete metrics and close the response
 * with those metrics. A reply without an array is returned unchanged.
 */
export function restoreKeyNumberMap(content: string): string {
  // Inside a string value the closing quote would be escaped, so only a key matches.
  const match = /"key_numbers"\s*:\s*(?=\[)/.exec(content);
  if (!match) return content;
  const start = match.index + match[0].length;
  const { end, lastSeparator } = arrayBounds(content, start);
  const entries = end === -1
    ? recoverTruncatedArray(content, start, lastSeparator)
    : parseArray(content.slice(start, end));
  if (!entries) return content;
  const suffix = end === -1 ? '}' : content.slice(end);
  return content.slice(0, start) + JSON.stringify(toKeyNumberMap(entries)) + suffix;
}
