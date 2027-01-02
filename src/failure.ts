import type { ProviderFailure } from '@archon/provider-contract';
import { AcpExitError, AcpIdleTimeoutError, AcpTimeoutError, AcpTransportError } from './acp/client';
import { MisconfiguredError } from './agents';

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function numberField(source: Record<string, unknown> | undefined, keys: string[]): number | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  const nested = record(source.response) ?? record(source.error);
  if (nested !== source) {
    for (const key of keys) {
      const value = nested?.[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
  }
  return undefined;
}

function stringField(source: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!source) return undefined;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

/**
 * Classify a failure from structured signals only: JSON-RPC error codes/HTTP status fields
 * on the error or its `data`, gRPC status codes, and process exit codes. Free prose is never
 * matched except the explicit vendor codes `RESOURCE_EXHAUSTED`, `usage limit`, and
 * `HTTP 401`/`403`.
 */
export function classifyFailure(error: unknown): ProviderFailure {
  const message = error instanceof Error ? error.message : String(error);
  const top = record(error);
  const data = record(top?.data) ?? top;
  const rawStatus = numberField(data, ['status', 'statusCode', 'httpStatus', 'http_status']);
  const statusCode = rawStatus ?? undefined;
  const rpcCode = typeof top?.code === 'number' ? top.code : undefined;
  const codeText =
    stringField(data, ['code', 'status', 'errorCode']) ??
    (error instanceof AcpTransportError ? error.code : undefined);

  const evidence = (): string => {
    const parts = [message || 'agent failure'];
    if (statusCode !== undefined) parts.push(`status=${String(statusCode)}`);
    if (codeText) parts.push(`code=${codeText}`);
    if (rpcCode !== undefined) parts.push(`rpc=${String(rpcCode)}`);
    return parts.join(' ');
  };

  if (error instanceof MisconfiguredError || (error instanceof AcpTransportError && error.code === 'ENOENT')) {
    return { class: 'misconfigured', evidence: evidence() };
  }
  if (error instanceof AcpIdleTimeoutError) {
    return { class: 'transient', evidence: `${evidence()} idle_timeout` };
  }
  if (error instanceof AcpTimeoutError) {
    return { class: 'transient', evidence: evidence() };
  }
  if (error instanceof AcpExitError) {
    return { class: 'transient', evidence: evidence() };
  }

  if (statusCode === 401 || statusCode === 403) return { class: 'auth', evidence: evidence() };
  if (statusCode === 429) return { class: 'rate_limited', evidence: evidence() };
  if (statusCode === 402) return { class: 'quota_exhausted', evidence: evidence() };
  if (statusCode === 529) return { class: 'overloaded', evidence: evidence() };
  if (statusCode === 408 || statusCode === 500 || statusCode === 502 || statusCode === 503 || statusCode === 504) {
    return { class: 'transient', evidence: evidence() };
  }

  switch (codeText) {
    case 'RESOURCE_EXHAUSTED':
      return { class: 'rate_limited', evidence: evidence() };
    case 'UNAUTHENTICATED':
    case 'PERMISSION_DENIED':
      return { class: 'auth', evidence: evidence() };
    case 'UNAVAILABLE':
      return { class: 'overloaded', evidence: evidence() };
    case 'DEADLINE_EXCEEDED':
    case 'INTERNAL':
    case 'ABORTED':
      return { class: 'transient', evidence: evidence() };
    case 'INVALID_ARGUMENT':
    case 'NOT_FOUND':
      return { class: 'misconfigured', evidence: evidence() };
    default:
      break;
  }

  // JSON-RPC method-not-found / invalid-params are setup problems, not retryable turns.
  if (rpcCode === -32601 || rpcCode === -32602) {
    return { class: 'misconfigured', evidence: evidence() };
  }

  if (/\bRESOURCE_EXHAUSTED\b/.test(message) || /\busage limit\b/i.test(message)) {
    return { class: 'rate_limited', evidence: evidence() };
  }
  if (/\bHTTP\s+401\b/i.test(message) || /\bHTTP\s+403\b/i.test(message)) {
    return { class: 'auth', evidence: evidence() };
  }

  return { class: 'unknown', evidence: evidence() };
}

/**
 * agy reports a spent usage window as an ordinary message that closes a turn ending in
 * `end_turn`, with no error code. Only that exact sentence, alone in the last message chunk,
 * counts: an answer that quotes it is not a refusal. The stated wait becomes `resetAt`, so the
 * engine can hold the run until the window reopens instead of judging the notice as an answer.
 */
const AGY_QUOTA_NOTICE =
  /^\s*(?:\u26a0\ufe0f?\s+)?Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in ((?:\d+[dhms])+)\.\s*$/u;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

export function agyQuotaFailure(lastMessageChunk: string, now = Date.now()): ProviderFailure | undefined {
  const wait = AGY_QUOTA_NOTICE.exec(lastMessageChunk)?.[1];
  if (!wait) return undefined;
  let ms = 0;
  for (const [, amount, unit] of wait.matchAll(/(\d+)([dhms])/g)) ms += Number(amount) * (UNIT_MS[unit] ?? 0);
  return {
    class: 'quota_exhausted',
    resetAt: new Date(now + ms).toISOString(),
    evidence: lastMessageChunk.trim(),
  };
}
