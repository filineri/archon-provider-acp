import Ajv from 'ajv';

const ajv = new Ajv({ strict: false, allErrors: true });

function fencedJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  const pattern = /```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi;
  for (const match of text.matchAll(pattern)) candidates.push(match[1].trim());
  return candidates;
}

/**
 * Parse the last balanced JSON object or array that starts at `start`, respecting strings.
 */
function balancedAt(text: string, start: number): string | undefined {
  const open = text[start];
  const close = open === '{' ? '}' : open === '[' ? ']' : '';
  if (!close) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === open) depth++;
    else if (char === close) {
      depth--;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

function looseJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (let index = text.length - 1; index >= 0; index--) {
    if (text[index] !== '{' && text[index] !== '[') continue;
    const slice = balancedAt(text, index);
    if (!slice) continue;
    try {
      JSON.parse(slice);
      candidates.push(slice);
    } catch {
      // keep scanning leftwards
    }
  }
  return candidates;
}

/**
 * `value` without the top-level keys the schema does not define, when it forbids them. Models
 * copy a key of a nested item (an ask's `artifacts`) next to the answer's own keys. The schema
 * gives such a key no meaning, so nothing Archon could read is lost. Nested values stay as they are.
 */
function withoutUndefinedKeys(value: unknown, schema: Record<string, unknown>): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const properties = schema.properties;
  if (schema.additionalProperties !== false || schema.patternProperties !== undefined) return value;
  if (properties === null || typeof properties !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => Object.hasOwn(properties, key)));
}

/**
 * Extract the last JSON value from a reply and validate it against the requested schema.
 * An answer that is valid but for undefined top-level keys is returned without them.
 * Returns `undefined` on any other parse or validation failure, leaving the miss to Archon.
 */
export function structuredOutputFromText(text: string, schema: Record<string, unknown>): unknown {
  let validate: ReturnType<typeof ajv.compile>;
  try {
    validate = ajv.compile(schema);
  } catch {
    return undefined;
  }
  const candidates = [...fencedJsonCandidates(text).reverse(), ...looseJsonCandidates(text)];
  for (const candidate of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (validate(value)) return value;
    const known = withoutUndefinedKeys(value, schema);
    if (validate(known)) return known;
  }
  return undefined;
}

export function structuredOutputInstruction(schema: Record<string, unknown>): string {
  const properties = schema.properties;
  const keys = properties !== null && typeof properties === 'object' ? Object.keys(properties) : [];
  return [
    '## Structured output',
    'End your answer with ONLY one JSON object matching this JSON Schema, inside a ```json fenced block.',
    'Do not add any text after the closing fence.',
    'Give the answer itself, not the schema with values in it: no "type", no "properties" wrapper.',
    ...(keys.length > 0 ? [`Its top-level keys are exactly: ${keys.join(', ')}.`] : []),
    '```json',
    JSON.stringify(schema),
    '```',
  ].join('\n');
}
