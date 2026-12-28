import { describe, expect, test } from 'bun:test';
import { structuredOutputFromText, structuredOutputInstruction } from '../src/structured';

const ask = {
  type: 'object',
  additionalProperties: false,
  properties: { question: { type: 'string' }, artifacts: { type: 'array' } },
  required: ['question', 'artifacts'],
};
const schema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    outcome: { type: 'string', enum: ['approve', 'return'] },
    summary: { type: 'string' },
    asks: { type: 'array', items: ask },
  },
  required: ['outcome', 'summary', 'asks'],
};
const answer = { outcome: 'return', summary: 'one', asks: [] };
const fenced = (text: string) => `Done.\n\n\`\`\`json\n${text}\n\`\`\``;

describe('structuredOutputFromText', () => {
  test('returns a valid answer unchanged', () => {
    expect(structuredOutputFromText(fenced(JSON.stringify(answer)), schema)).toEqual(answer);
  });

  test('drops a nested key repeated at the top level', () => {
    const text = fenced(JSON.stringify({ ...answer, artifacts: [{ path: 'a.md' }] }));
    expect(structuredOutputFromText(text, schema)).toEqual(answer);
  });

  test('reads the answer out of a schema echo that never closes', () => {
    const inner = JSON.stringify({ ...answer, artifacts: [] });
    const text = fenced(`{"type":"object","additionalProperties":false,"properties":${inner}`);
    expect(structuredOutputFromText(text, schema)).toEqual(answer);
  });

  test('still refuses a missing key, a wrong value and an undefined nested key', () => {
    const { outcome: _outcome, ...missing } = answer;
    for (const bad of [
      { ...missing, artifacts: [] },
      { ...answer, outcome: 'maybe', artifacts: [] },
      { ...answer, asks: [{ question: 'q', artifacts: [], extra: 1 }] },
    ])
      expect(structuredOutputFromText(fenced(JSON.stringify(bad)), schema)).toBeUndefined();
  });

  test('an object of undefined keys only never passes as an empty answer', () => {
    const optional = { ...schema, required: [] };
    const text = fenced('{"error":"failed"}');
    expect(structuredOutputFromText(text, optional)).toBeUndefined();
    expect(structuredOutputFromText(text, { ...optional, properties: {} })).toBeUndefined();
  });

  test('drops nothing when the schema composes others', () => {
    const composed = { ...schema, allOf: [{ properties: { artifacts: { type: 'string' } } }] };
    const text = fenced(JSON.stringify({ ...answer, artifacts: [] }));
    expect(structuredOutputFromText(text, composed)).toBeUndefined();
  });

  test('prefers the answer inside a closed echo over the echo itself', () => {
    const typed = {
      type: 'object',
      additionalProperties: false,
      properties: { type: { type: 'string' }, summary: { type: 'string' } },
      required: ['type'],
    };
    const inner = { type: 'fix', summary: 'one', artifacts: [] };
    const echo = JSON.stringify({ type: 'object', additionalProperties: false, properties: inner });
    expect(structuredOutputFromText(fenced(echo), typed)).toEqual({ type: 'fix', summary: 'one' });
  });

  test('prefers the whole answer over a nested item that also fits', () => {
    const loose = {
      type: 'object',
      additionalProperties: false,
      properties: { summary: { type: 'string' }, items: { type: 'array' } },
      required: ['summary'],
    };
    const value = { summary: 'whole', items: [{ summary: 'part', extra: 1 }], artifacts: [] };
    expect(structuredOutputFromText(fenced(JSON.stringify(value)), loose)).toEqual({
      summary: 'whole',
      items: [{ summary: 'part', extra: 1 }],
    });
  });

  test('keeps undefined keys when the schema allows them', () => {
    const open = { ...schema, additionalProperties: true };
    const value = { ...answer, extra: 1 };
    expect(structuredOutputFromText(fenced(JSON.stringify(value)), open)).toEqual(value);
  });
});

test('the instruction names the top-level keys', () => {
  expect(structuredOutputInstruction(schema)).toContain('exactly: outcome, summary, asks.');
});
