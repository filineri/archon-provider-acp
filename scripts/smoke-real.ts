/**
 * One real smoke turn per agent: "Reply with exactly: PONG" in a temp dir.
 * Prints a JSON summary (no credentials, no environment values).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpProvider } from '../src/provider';
import { AGENT_IDS, type AgentId } from '../src/agents';

const TIMEOUT_MS = 180_000;

async function smoke(agent: AgentId): Promise<Record<string, unknown>> {
  const cwd = mkdtempSync(join(tmpdir(), `acp-smoke-${agent}-`));
  const provider = new AcpProvider();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('smoke timeout')), TIMEOUT_MS);
  let text = '';
  let failure: unknown;
  let stopReason: unknown;
  let chunks = 0;
  let error: string | undefined;
  try {
    for await (const chunk of provider.sendQuery('Reply with exactly: PONG', cwd, undefined, {
      model: agent,
      abortSignal: controller.signal,
    })) {
      chunks++;
      if (chunk.type === 'result') {
        text = chunk.text ?? '';
        failure = chunk.failure;
        stopReason = chunk.stopReason;
      }
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    clearTimeout(timer);
    rmSync(cwd, { recursive: true, force: true });
  }
  return {
    agent,
    pass: text.trim().includes('PONG'),
    text: text.slice(0, 500),
    stopReason,
    failure: failure ?? null,
    error: error ?? null,
    chunks,
  };
}

const results: Record<string, unknown>[] = [];
for (const agent of AGENT_IDS) {
  process.stderr.write(`smoke: ${agent}\n`);
  results.push(await smoke(agent));
}
process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
