#!/usr/bin/env bun
/**
 * Fake ACP v1 agent used by unit and conformance tests. It speaks newline-delimited
 * JSON-RPC over stdio and selects behaviour from markers in the prompt text.
 */
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';

if (process.argv.includes('--help')) {
  process.stdout.write('Usage: fake-acp-agent [--help]\nRuns a fake ACP agent over stdio\n');
  process.exit(0);
}

const logPath = process.env.FAKE_ACP_LOG;
function log(method: string): void {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${method}\n`);
  } catch {
    // logging is best effort
  }
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function notify(method: string, params: unknown): void {
  send({ method, params });
}

function respond(id: string | number, result: unknown): void {
  send({ id, result });
}

function respondError(
  id: string | number,
  code: number,
  message: string,
  data: unknown
): void {
  send({ id, error: { code, message, data } });
}

let nextAgentRequestId = 9000;
const pending = new Map<number, (message: Record<string, unknown>) => void>();

function request(method: string, params: unknown): Promise<Record<string, unknown>> {
  const id = nextAgentRequestId++;
  return new Promise(resolve => {
    pending.set(id, resolve);
    send({ id, method, params });
  });
}

function block(text: string): Record<string, unknown> {
  return { type: 'text', text };
}

function update(sessionId: string, value: Record<string, unknown>): void {
  notify('session/update', { sessionId, update: value });
}

function finish(id: string | number, usage = true): void {
  respond(id, {
    stopReason: 'end_turn',
    ...(usage
      ? {
          usage: {
            totalTokens: 12,
            inputTokens: 7,
            outputTokens: 5,
            cachedReadTokens: 1,
            cachedWriteTokens: 0,
          },
        }
      : {}),
  });
}

async function handlePrompt(id: string | number, sessionId: string, prompt: string): Promise<void> {
  if (prompt.includes('rate-limit')) {
    respondError(id, -32000, 'RESOURCE_EXHAUSTED: usage limit reached', {
      code: 'RESOURCE_EXHAUSTED',
      status: 429,
    });
    return;
  }
  if (prompt.includes('auth-error')) {
    respondError(id, -32001, 'HTTP 401 Unauthorized', { status: 401 });
    return;
  }
  if (prompt.includes('quota-notice') || prompt.includes('quota-quoted')) {
    const notice =
      '\n\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h40m26s.\n';
    if (prompt.includes('quota-notice')) {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: block('partial work') });
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: block(notice) });
    } else {
      update(sessionId, { sessionUpdate: 'agent_message_chunk', content: block(`The log says: ${notice}`) });
    }
    finish(id, false);
    return;
  }
  if (prompt.includes('structured-invalid')) {
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: block('Here it is:\n```json\n{"answer": 42}\n```'),
    });
    finish(id, false);
    return;
  }
  if (prompt.includes('structured')) {
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: block('Here it is:\n```json\n{"answer":"ok"}\n```'),
    });
    finish(id, false);
    return;
  }
  if (prompt.includes('permission')) {
    const answer = await request('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'perm-1', title: 'Write a file' },
      options: [
        { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const result = answer.result as Record<string, unknown> | undefined;
    const outcome = result?.outcome as Record<string, unknown> | undefined;
    const selected =
      outcome?.outcome === 'selected' && typeof outcome.optionId === 'string'
        ? outcome.optionId
        : 'none';
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: block(`SELECTED ${selected}`),
    });
    finish(id, false);
    return;
  }
  if (prompt.includes('tool')) {
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'Read a file',
      name: 'read',
      kind: 'read',
      rawInput: { path: 'notes.txt' },
    });
    update(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'completed',
      content: [
        { type: 'content', content: block('file body') },
      ],
    });
    update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-2',
      title: 'Run a command',
      name: 'bash',
      kind: 'execute',
      rawInput: { command: 'sleep 100' },
    });
    finish(id, false);
    return;
  }
  if (prompt.includes('cancel')) {
    update(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: block('working...'),
    });
    // Deliberately never answer: the provider must cancel, then kill the process tree.
    return;
  }
  if (prompt.includes('idle')) {
    // Deliberately silent; the idle watchdog must fail the turn.
    return;
  }
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: block('thinking') });
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: block('PO') });
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: block('NG') });
  finish(id);
}

const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  if (typeof message.method === 'string') {
    log(message.method);
    if (message.id !== undefined && message.id !== null) {
      const id = message.id as string | number;
      const method = message.method;
      if (method === 'initialize') {
        respond(id, {
          protocolVersion: 1,
          agentCapabilities:
            process.env.FAKE_ACP_RESUME === 'resume'
              ? { sessionCapabilities: { resume: {} } }
              : process.env.FAKE_ACP_RESUME === 'load'
                ? { loadSession: true }
                : {},
          authMethods: [],
          agentInfo: { name: 'fake-acp-agent', version: '1' },
        });
        return;
      }
      if (method === 'session/new') {
        respond(id, { sessionId: 'fake-session-1' });
        return;
      }
      if (method === 'session/resume' || method === 'session/load') {
        const params = (message.params ?? {}) as Record<string, unknown>;
        if (params.sessionId === 'gone') respondError(id, -32002, 'Resource not found', {});
        else if (params.sessionId === 'broken') respondError(id, -32603, 'Internal error', {});
        else {
          if (method === 'session/load') {
            update(String(params.sessionId), { sessionUpdate: 'agent_message_chunk', content: block('OLD ANSWER') });
          }
          respond(id, {});
        }
        return;
      }
      if (method === 'session/prompt') {
        const params = (message.params ?? {}) as Record<string, unknown>;
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : 'fake-session-1';
        const blocks = Array.isArray(params.prompt) ? params.prompt : [];
        const first = blocks[0] as Record<string, unknown> | undefined;
        const text = typeof first?.text === 'string' ? first.text : '';
        void handlePrompt(id, sessionId, text);
        return;
      }
      respondError(id, -32601, `Unsupported method: ${method}`, {});
      return;
    }
    if (message.method === 'session/cancel') {
      process.exit(0);
    }
    return;
  }
  if (typeof message.id === 'number') {
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message);
    }
  }
});
lines.on('close', () => {
  process.exit(0);
});
