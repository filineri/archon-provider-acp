import { truncateToolOutput, type ProviderStopReason } from '@archon/provider-contract';

export function contentText(content: unknown): string {
  if (content === null || typeof content !== 'object') return '';
  const block = content as Record<string, unknown>;
  return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function toolOutput(update: Record<string, unknown>): {
  output?: string;
  outputTruncated?: true;
} {
  if (update.rawOutput !== undefined) {
    const text = stringify(update.rawOutput);
    return text ? truncateToolOutput(text) : {};
  }
  if (!Array.isArray(update.content)) return {};
  const parts: string[] = [];
  for (const entry of update.content) {
    if (entry === null || typeof entry !== 'object') continue;
    const content = entry as Record<string, unknown>;
    if (content.type === 'content') {
      const text = contentText(content.content);
      if (text) parts.push(text);
    } else if (content.type === 'diff') {
      if (typeof content.path === 'string') parts.push(`diff: ${content.path}`);
    } else if (content.type === 'terminal') {
      const id = typeof content.terminalId === 'string' ? content.terminalId : '';
      parts.push(id ? `terminal: ${id}` : 'terminal output');
    }
  }
  const text = parts.join('\n');
  return text ? truncateToolOutput(text) : {};
}

export function acpStopReason(value: unknown): ProviderStopReason | undefined {
  switch (value) {
    case 'end_turn':
    case 'max_tokens':
    case 'max_turn_requests':
    case 'refusal':
    case 'cancelled':
      return value;
    default:
      return undefined;
  }
}

export interface AcpUsage {
  totalTokens?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  thoughtTokens?: unknown;
  cachedReadTokens?: unknown;
  cachedWriteTokens?: unknown;
}

export function usageTokens(usage: unknown): {
  tokens?: { input: number; output: number; total?: number; cacheRead?: number; cacheWrite?: number };
} {
  if (usage === null || typeof usage !== 'object') return {};
  const value = usage as AcpUsage;
  if (typeof value.inputTokens !== 'number' || typeof value.outputTokens !== 'number') return {};
  const tokens: {
    input: number;
    output: number;
    total?: number;
    cacheRead?: number;
    cacheWrite?: number;
  } = {
    input: value.inputTokens,
    output: value.outputTokens,
  };
  if (typeof value.totalTokens === 'number') tokens.total = value.totalTokens;
  if (typeof value.cachedReadTokens === 'number') tokens.cacheRead = value.cachedReadTokens;
  if (typeof value.cachedWriteTokens === 'number') tokens.cacheWrite = value.cachedWriteTokens;
  return { tokens };
}
