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

/** The index just past the array opening at `start`, or -1 when it never closes. */
function arrayEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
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
 * off after it still reaches the parser's recovery with its numbers. Anything
 * without a complete array (cut off inside it, already a map, not JSON) is
 * returned unchanged for the parser to handle as it would from Claude.
 */
export function restoreKeyNumberMap(content: string): string {
  // Inside a string value the closing quote would be escaped, so only a key matches.
  const match = /"key_numbers"\s*:\s*(?=\[)/.exec(content);
  if (!match) return content;
  const start = match.index + match[0].length;
  const end = arrayEnd(content, start);
  if (end === -1) return content;
  try {
    const entries = JSON.parse(content.slice(start, end)) as unknown[];
    return content.slice(0, start) + JSON.stringify(toKeyNumberMap(entries)) + content.slice(end);
  } catch {
    return content;
  }
}
