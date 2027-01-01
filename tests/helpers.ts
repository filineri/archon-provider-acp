import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface FakeAgentEnvironment {
  dir: string;
  env: NodeJS.ProcessEnv;
  cleanup(): void;
}

/**
 * Create one executable per agent command that runs the fake ACP agent, then prepend
 * their directory to PATH. Production resolution is unchanged: the provider still finds
 * its agent through PATH.
 */
export function createFakeAgentEnvironment(options: { logFile?: string } = {}): FakeAgentEnvironment {
  const dir = mkdtempSync(join(tmpdir(), 'acp-fake-bin-'));
  const fake = join(import.meta.dir, 'fixtures', 'fake-acp-agent.ts');
  for (const name of ['agy', 'command-code', 'vibe-acp', 'opencode', 'atomcode']) {
    const path = join(dir, name);
    writeFileSync(
      path,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`
    );
    chmodSync(path, 0o755);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH ?? ''}`,
    ...(options.logFile ? { FAKE_ACP_LOG: options.logFile } : {}),
  };
  return {
    dir,
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'acp-cwd-'));
}
