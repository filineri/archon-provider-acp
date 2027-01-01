import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { join } from 'node:path';
import { connectProvider, type ConnectedProvider } from '@archon/provider-contract/plugin';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import { createFakeAgentEnvironment, tempDir, type FakeAgentEnvironment } from './helpers';

const root = join(import.meta.dir, '..');
const binary = join(root, 'dist', 'archon-provider-acp-linux-x64');

function buildBinary(): void {
  const build = Bun.spawnSync([process.execPath, 'run', 'build'], {
    cwd: root,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (build.exitCode !== 0) throw new Error('failed to build archon-provider-acp');
}

describe('compiled plugin over stdio', () => {
  let fake: FakeAgentEnvironment;
  let cwd: string;
  let child: ChildProcess;
  let client: ConnectedProvider;

  beforeAll(async () => {
    buildBinary();
    fake = createFakeAgentEnvironment();
    cwd = tempDir();
    child = spawn(binary, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: fake.env,
    });
    child.stderr?.resume();
    client = await connectProvider({
      readable: Readable.toWeb(child.stdout!),
      writable: Writable.toWeb(child.stdin!),
    });
  });

  afterAll(async () => {
    await client.close();
    await new Promise<void>(resolve => child.once('close', () => resolve()));
    fake.cleanup();
    rmSync(cwd, { recursive: true, force: true });
  });

  test('descriptor and optional hooks are served by the binary', async () => {
    expect(client.getType()).toBe('acp');
    expect(client.descriptor.protocol).toBe(PROVIDER_PLUGIN_PROTOCOL);
    const listing = { env: {}, signal: new AbortController().signal };
    const installed = await client.listModels({ ...listing, scope: 'install' });
    expect(installed.state === 'models' && installed.models.map(model => model.id)).toEqual(['agy', 'goat', 'vibe', 'opencode', 'atomcode']);
    expect(await client.listModels({ ...listing, scope: 'user' })).toEqual({ state: 'not_connected' });
    const { checks } = await client.diagnose({ signal: new AbortController().signal });
    expect(checks.every(check => check.status === 'ok')).toBe(true);
  });

  test('passes conformance against the compiled executable', async () => {
    const failures = await runProviderConformance({
      capabilities: client.getCapabilities(),
      turns: [
        {
          name: 'text',
          run: () => client.sendQuery('text', cwd, undefined, { model: 'agy' }),
        },
      ],
      toolTurn: {
        name: 'tool',
        run: () => client.sendQuery('tool', cwd, undefined, { model: 'agy' }),
      },
      failureCases: [
        {
          name: 'rate-limit',
          expected: 'rate_limited',
          evidence: 'RESOURCE_EXHAUSTED',
          run: () => client.sendQuery('rate-limit', cwd, undefined, { model: 'agy' }),
        },
        {
          name: 'auth',
          expected: 'auth',
          evidence: 'HTTP 401',
          run: () => client.sendQuery('auth-error', cwd, undefined, { model: 'agy' }),
        },
      ],
    });
    expect(failures).toEqual([]);
  });

  test('a real cancellation produces no settled chunk', async () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    const run = (async () => {
      for await (const chunk of client.sendQuery('cancel', cwd, undefined, {
        model: 'agy',
        abortSignal: controller.signal,
      })) {
        chunks.push(chunk.type);
      }
    })();
    setTimeout(() => controller.abort(), 200);
    await run;
    expect(chunks).not.toContain('settled');
  });
});
