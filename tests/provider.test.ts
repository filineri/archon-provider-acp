import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import type { ProviderChunk } from '@archon/provider-contract';
import { AcpProvider } from '../src/provider';
import { resolveSessionModel, sessionModelRequest } from '../src/agents';
import { createFakeAgentEnvironment, tempDir, type FakeAgentEnvironment } from './helpers';

const schema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};

let fake: FakeAgentEnvironment;
let cwd: string;
let provider: AcpProvider;

beforeAll(() => {
  fake = createFakeAgentEnvironment();
  cwd = tempDir();
  provider = new AcpProvider({ env: fake.env, idleTimeoutMs: 3_000 });
});

afterAll(() => {
  fake.cleanup();
  rmSync(cwd, { recursive: true, force: true });
});

async function collect(
  prompt: string,
  options: Parameters<AcpProvider['sendQuery']>[3] = {}
): Promise<ProviderChunk[]> {
  return await Array.fromAsync(
    provider.sendQuery(prompt, cwd, undefined, { model: 'agy', ...options })
  );
}

describe('ACP provider', () => {
  test('maps a text turn and usage, then settles', async () => {
    const chunks = await collect('text');
    expect(chunks.map(chunk => chunk.type)).toEqual([
      'agent_thought_chunk',
      'agent_message_chunk',
      'result',
      'settled',
    ]);
    expect(chunks[0]).toEqual({ type: 'agent_thought_chunk', text: 'thinking' });
    expect(chunks[1]).toEqual({ type: 'agent_message_chunk', text: 'PONG' });
    const result = chunks[2];
    if (result.type !== 'result') throw new Error('expected result');
    expect(result.text).toBe('PONG');
    expect(result.stopReason).toBe('end_turn');
    expect(result.tokens).toEqual({
      input: 7,
      output: 5,
      total: 12,
      cacheRead: 1,
      cacheWrite: 0,
    });
    expect(result.failure).toBeUndefined();
    expect(chunks[3]).toEqual({ type: 'settled' });
  });

  test('maps tool calls and closes an interrupted call as cancelled', async () => {
    const chunks = await collect('tool');
    const calls = chunks.filter(
      (chunk): chunk is Extract<ProviderChunk, { type: 'tool_call' | 'tool_call_update' }> =>
        chunk.type === 'tool_call' || chunk.type === 'tool_call_update'
    );
    expect(calls).toEqual([
      {
        type: 'tool_call',
        toolCallId: 'tool-1',
        name: 'read',
        title: 'Read a file',
        rawInput: { path: 'notes.txt' },
      },
      {
        type: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        output: 'file body',
      },
      {
        type: 'tool_call',
        toolCallId: 'tool-2',
        name: 'bash',
        title: 'Run a command',
        rawInput: { command: 'sleep 100' },
      },
      { type: 'tool_call_update', toolCallId: 'tool-2', status: 'cancelled' },
    ]);
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
  });

  test('auto-selects allow_always for a permission request', async () => {
    const chunks = await collect('permission');
    const result = chunks.find(chunk => chunk.type === 'result');
    if (result?.type !== 'result') throw new Error('expected result');
    expect(result.text).toBe('SELECTED allow-always');
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
  });

  test('extracts and validates structured output', async () => {
    const chunks = await collect('structured', {
      outputFormat: { type: 'json_schema', schema },
    });
    const result = chunks.find(chunk => chunk.type === 'result');
    if (result?.type !== 'result') throw new Error('expected result');
    expect(result.structuredOutput).toEqual({ answer: 'ok' });
  });

  test('omits structuredOutput when the answer fails the schema', async () => {
    const chunks = await collect('structured-invalid', {
      outputFormat: { type: 'json_schema', schema },
    });
    const result = chunks.find(chunk => chunk.type === 'result');
    if (result?.type !== 'result') throw new Error('expected result');
    expect(result.structuredOutput).toBeUndefined();
    expect(result.isError).toBeUndefined();
  });

  test('maps a vendor rate-limit error to the rate_limited class', async () => {
    const chunks = await collect('rate-limit');
    const result = chunks.find(chunk => chunk.type === 'result');
    if (result?.type !== 'result') throw new Error('expected result');
    expect(result.isError).toBe(true);
    expect(result.failure?.class).toBe('rate_limited');
    expect(result.failure?.evidence).toContain('RESOURCE_EXHAUSTED');
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
  });

  test('maps an HTTP 401 to the auth class', async () => {
    const chunks = await collect('auth-error');
    const result = chunks.find(chunk => chunk.type === 'result');
    if (result?.type !== 'result') throw new Error('expected result');
    expect(result.failure?.class).toBe('auth');
    expect(result.failure?.evidence).toContain('HTTP 401');
  });

  test('cancellation sends session/cancel and never settles', async () => {
    const controller = new AbortController();
    const chunks: ProviderChunk[] = [];
    const started = Date.now();
    const run = (async () => {
      for await (const chunk of provider.sendQuery('cancel', cwd, undefined, {
        model: 'agy',
        abortSignal: controller.signal,
      })) {
        chunks.push(chunk);
      }
    })();
    setTimeout(() => controller.abort(), 200);
    await run;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(chunks.some(chunk => chunk.type === 'settled')).toBe(false);
  });

  test('checkCredential runs initialize only', async () => {
    const logFile = join(tmpdir(), `acp-credential-${Date.now()}.log`);
    const logged = createFakeAgentEnvironment({ logFile });
    try {
      const checking = new AcpProvider({ env: logged.env, idleTimeoutMs: 3_000 });
      const status = await checking.checkCredential({
        model: 'agy',
        cwd,
        env: Object.fromEntries(
          Object.entries(logged.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
        ),
        signal: new AbortController().signal,
      });
      expect(status).toEqual({ state: 'usable', source: 'native' });
      const methods = readFileSync(logFile, 'utf8').trim().split('\n');
      expect(methods).toContain('initialize');
      expect(methods).not.toContain('session/new');
      expect(methods).not.toContain('session/prompt');
    } finally {
      logged.cleanup();
      rmSync(logFile, { force: true });
    }
  });

  test('diagnose checks each agent without starting a session', async () => {
    const { checks } = await provider.diagnose({ signal: new AbortController().signal });
    expect(checks.map(check => check.id)).toEqual(['agent-agy', 'agent-goat', 'agent-vibe', 'agent-opencode', 'agent-atomcode']);
    expect(checks.every(check => check.status === 'ok')).toBe(true);
    expect(JSON.stringify(checks)).not.toContain('selected');
  });

  test('listModels lists every agent', async () => {
    const listing = { env: {}, signal: new AbortController().signal };
    const installed = await provider.listModels({ ...listing, scope: 'install' });
    expect(installed.state === 'models' && installed.models.map(model => model.id)).toEqual(['agy', 'goat', 'vibe', 'opencode', 'atomcode']);
    expect(await provider.listModels({ ...listing, scope: 'user' })).toEqual({ state: 'not_connected' });
  });
});

describe('provider conformance (in process)', () => {
  test('passes every contract check', async () => {
    const failures = await runProviderConformance({
      capabilities: provider.getCapabilities(),
      turns: [{ name: 'text', run: () => provider.sendQuery('text', cwd, undefined, { model: 'agy' }) }],
      toolTurn: {
        name: 'tool',
        run: () => provider.sendQuery('tool', cwd, undefined, { model: 'agy' }),
      },
      failureCases: [
        {
          name: 'rate-limit',
          expected: 'rate_limited',
          evidence: 'RESOURCE_EXHAUSTED',
          run: () => provider.sendQuery('rate-limit', cwd, undefined, { model: 'agy' }),
        },
        {
          name: 'auth',
          expected: 'auth',
          evidence: 'HTTP 401',
          run: () => provider.sendQuery('auth-error', cwd, undefined, { model: 'agy' }),
        },
      ],
    });
    expect(failures).toEqual([]);
  });
});

describe('opencode agent', () => {
  test('parses opencode/<provider>/<model> and passes the model through OPENCODE_MODEL', async () => {
    const { parseModel, buildAgentCommand } = await import('../src/agents');
    const parsed = parseModel('opencode/opencode/some-model-free');
    expect(parsed).toEqual({ agent: 'opencode', modelId: 'opencode/some-model-free' });
    const dir = (await import('node:fs')).mkdtempSync('/tmp/oc-');
    const bin = `${dir}/opencode`;
    (await import('node:fs')).writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
    const cmd = buildAgentCommand(parsed, { PATH: dir });
    expect(cmd.args).toEqual(['acp']);
    expect(cmd.env).toEqual({ OPENCODE_MODEL: 'opencode/some-model-free' });
  });
});

describe('agy model selection over ACP', () => {
  const offered = {
    sessionId: 's',
    models: {
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
      ],
      currentModelId: 'gemini-4-neon-high',
    },
  };
  test('resolves a display name to the session model id', () => {
    expect(resolveSessionModel('Claude Sonnet 5.5 (Medium)', offered)).toBe('claude-sonnet-5-5-medium');
  });
  test('accepts the model id itself', () => {
    expect(resolveSessionModel('claude-sonnet-5-5-medium', offered)).toBe('claude-sonnet-5-5-medium');
  });
  test('fails closed when the model is not offered instead of running the default', () => {
    expect(() => resolveSessionModel('Claude Opus 9', offered)).toThrow(/not offered/);
  });
});

describe('atomcode model selection over ACP', () => {
  async function run(model: string): Promise<{ chunks: ProviderChunk[]; methods: string[] }> {
    const logFile = join(tmpdir(), `acp-atomcode-${Date.now()}.log`);
    const logged = createFakeAgentEnvironment({ logFile });
    try {
      const selecting = new AcpProvider({ env: logged.env, idleTimeoutMs: 3_000 });
      const chunks = await Array.fromAsync(selecting.sendQuery('text', cwd, undefined, { model }));
      return { chunks, methods: readFileSync(logFile, 'utf8').trim().split('\n') };
    } finally {
      logged.cleanup();
      rmSync(logFile, { force: true });
    }
  }

  test('selects the model through its config option before the prompt', async () => {
    const { chunks, methods } = await run('atomcode/fast');
    expect(methods).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/prompt']);
    expect(chunks.at(-1)).toEqual({ type: 'settled' });
  });
  test('keeps the configured default without a model id', async () => {
    const { methods } = await run('atomcode');
    expect(methods).toEqual(['initialize', 'session/new', 'session/prompt']);
  });
  test('sends no prompt when the model is not offered', async () => {
    const { chunks, methods } = await run('atomcode/missing');
    expect(methods).toEqual(['initialize', 'session/new']);
    const result = chunks.find(chunk => chunk.type === 'result');
    expect(result?.type === 'result' && result.failure?.class).toBe('misconfigured');
  });
  test('resolves a display name to the option value', () => {
    const configOptions = [
      { id: 'mode', category: 'mode', options: [{ value: 'fast', name: 'Fast Model' }] },
      { id: 'llm', category: 'model', options: [{ value: 'fast', name: 'Fast Model' }] },
    ];
    expect(sessionModelRequest('Fast Model', { configOptions })).toEqual({
      method: 'session/set_config_option',
      params: { configId: 'llm', value: 'fast' },
    });
  });
  test('an agent that lists models keeps session/set_model', () => {
    const session = {
      models: { availableModels: [{ modelId: 'a', name: 'A' }] },
      configOptions: [{ id: 'model', category: 'model', options: [{ value: 'b', name: 'B' }] }],
    };
    expect(sessionModelRequest('a', session)).toEqual({ method: 'session/set_model', params: { modelId: 'a' } });
  });
});
