import { OPENAI_STRICT_RESPONSE_JSON_SCHEMA, restoreKeyNumberMap } from '../../openai/openai-strict-response';
import {
  ASK_LINC_RESPONSE_JSON_SCHEMA,
  parseStructuredResponseWithFormat,
} from '../../openai/structured-response';

const cash = { value: 24000, unit: 'usd', provenance: 'cash_total' };
const months = { value: 6, unit: 'months', provenance: 'emergency_fund_months' };

function reply(keyNumbers: unknown, summary = 'You have six months covered.'): string {
  return JSON.stringify({
    summary,
    key_numbers: keyNumbers,
    insights: ['Cash covers expenses.'],
    suggested_actions: ['Keep it there.'],
  });
}

function restored(keyNumbers: unknown): unknown {
  return JSON.parse(restoreKeyNumberMap(reply(keyNumbers))).key_numbers;
}

describe('OPENAI_STRICT_RESPONSE_JSON_SCHEMA', () => {
  // OpenAI's own rules for strict mode; breaking either is a 400 on every call.
  it('closes every object and requires each of its keys', () => {
    let objects = 0;
    const visit = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const schema = node as Record<string, unknown>;
      if (schema.type === 'object') {
        objects += 1;
        expect(schema.additionalProperties).toBe(false);
        expect([...(schema.required as string[])].sort())
          .toEqual(Object.keys(schema.properties as object).sort());
      }
      Object.values(schema).forEach(visit);
    };
    visit(OPENAI_STRICT_RESPONSE_JSON_SCHEMA);
    expect(objects).toBe(2);
  });

  it('carries every field of the shared contract, in its order', () => {
    expect(Object.keys(OPENAI_STRICT_RESPONSE_JSON_SCHEMA.properties))
      .toEqual(Object.keys(ASK_LINC_RESPONSE_JSON_SCHEMA.properties));
    const { name, ...metric } = OPENAI_STRICT_RESPONSE_JSON_SCHEMA.properties.key_numbers.items.properties;
    expect(name.type).toBe('string');
    expect(metric).toEqual(ASK_LINC_RESPONSE_JSON_SCHEMA.properties.key_numbers.additionalProperties.properties);
  });
});

describe('restoreKeyNumberMap', () => {
  it('gives the parser exactly what the map form would have', () => {
    const wire = reply([{ name: 'total_cash', ...cash }, { name: 'months_covered', ...months }]);
    const map = reply({ total_cash: cash, months_covered: months });
    expect(restoreKeyNumberMap(wire)).toBe(map);
    expect(parseStructuredResponseWithFormat(restoreKeyNumberMap(wire)))
      .toEqual(parseStructuredResponseWithFormat(map));
  });

  it('turns an empty list into an empty map', () => {
    expect(restored([])).toEqual({});
  });

  it('keeps the first entry when a name repeats', () => {
    expect(restored([
      { name: 'total_cash', ...cash },
      { name: ' total_cash ', ...cash, value: 1 },
      { name: 'months_covered', ...months },
    ])).toEqual({ total_cash: cash, months_covered: months });
  });

  it('drops entries without a usable name and keeps the rest', () => {
    expect(restored([
      { name: '', ...cash },
      { name: '   ', ...cash },
      { name: 7, ...cash },
      { ...cash },
      null,
      'total_cash',
      [cash],
      { name: 'months_covered', ...months },
    ])).toEqual({ months_covered: months });
  });

  it('treats an object-prototype name as an ordinary name', () => {
    const out = restoreKeyNumberMap(reply([{ name: '__proto__', ...cash }, { name: 'constructor', ...months }]));
    expect(Object.keys(JSON.parse(out).key_numbers)).toEqual(['__proto__', 'constructor']);
  });

  it('is not misled by brackets, quotes or the field name inside strings', () => {
    const summary = 'The "key_numbers": [ list ] says "six" \\ months.';
    const tricky = { ...cash, provenance: 'a]"[b' };
    const parsed = JSON.parse(restoreKeyNumberMap(reply([{ name: 'odd ]" name', ...tricky }], summary)));
    expect(parsed.summary).toBe(summary);
    expect(parsed.key_numbers).toEqual({ 'odd ]" name': tricky });
  });

  it('keeps the numbers of an answer cut off after them', () => {
    const cut = (text: string) => text.slice(0, text.indexOf('],"suggested_actions"'));
    const wire = parseStructuredResponseWithFormat(restoreKeyNumberMap(cut(reply([{ name: 'total_cash', ...cash }]))));
    const map = parseStructuredResponseWithFormat(cut(reply({ total_cash: cash })));
    expect(wire).toEqual(map);
    expect(wire.response.key_numbers).toEqual({ total_cash: cash });
  });

  it('judges an answer cut off inside the numbers as it judges the map form', () => {
    const cut = (text: string) => text.slice(0, text.indexOf('"unit"'));
    const wire = cut(reply([{ name: 'total_cash', ...cash }]));
    expect(restoreKeyNumberMap(wire)).toBe(wire);
    expect(parseStructuredResponseWithFormat(wire).format)
      .toBe(parseStructuredResponseWithFormat(cut(reply({ total_cash: cash }))).format);
  });

  it.each(['', 'I cannot answer that.', reply({ total_cash: cash })])('returns %j unchanged', (content) => {
    expect(restoreKeyNumberMap(content)).toBe(content);
  });
});
