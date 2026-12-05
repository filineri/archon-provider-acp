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
 * Extract the last JSON value from a reply and validate it against the requested schema.
 * Returns `undefined` on any parse or validation failure, leaving the miss to Archon.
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
  }
  return undefined;
}

export function structuredOutputInstruction(schema: Record<string, unknown>): string {
  return [
    '## Structured output',
    'End your answer with ONLY one JSON object matching this JSON Schema, inside a ```json fenced block.',
    'Do not add any text after the closing fence.',
    '```json',
    JSON.stringify(schema),
    '```',
  ].join('\n');
}
