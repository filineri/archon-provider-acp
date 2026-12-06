import { accessSync, constants, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, join } from 'node:path';

export type AgentId = 'agy' | 'goat' | 'vibe' | 'opencode';

export interface AgentSpec {
  id: AgentId;
  command: string;
  args: string[];
  fallback: string;
  label: string;
}

export const AGENTS: Record<AgentId, AgentSpec> = {
  agy: {
    id: 'agy',
    command: 'agy',
    args: ['acp'],
    fallback: '/home/ta-pilot/.local/bin/agy',
    label: 'Antigravity (Gemini)',
  },
  goat: {
    id: 'goat',
    command: 'command-code',
    args: ['acp'],
    fallback: '/home/ta-pilot/ta-factory-tools-20261203/bin/command-code',
    label: 'Command Code',
  },
  vibe: {
    id: 'vibe',
    command: 'vibe-acp',
    args: [],
    fallback: '/home/ta-pilot/.local/bin/vibe-acp',
    label: 'Mistral Vibe',
  },
  opencode: {
    id: 'opencode',
    command: 'opencode',
    args: ['acp'],
    fallback: '/home/ta-pilot/ta-factory-tools-20261203/opencode/bin/opencode',
    label: 'OpenCode',
  },
};

export const AGENT_IDS = Object.keys(AGENTS) as AgentId[];

export class MisconfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MisconfiguredError';
  }
}

export interface ParsedModel {
  agent: AgentId;
  modelId?: string;
}

export function parseModel(model: string | undefined): ParsedModel {
  const trimmed = model?.trim();
  if (!trimmed) {
    throw new MisconfiguredError('acp: run config "model" is required (agy, goat, vibe, opencode, or <agent>/<model-id>)');
  }
  const slash = trimmed.indexOf('/');
  const agent = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const modelId = slash === -1 ? undefined : trimmed.slice(slash + 1) || undefined;
  if (!Object.hasOwn(AGENTS, agent)) {
    throw new MisconfiguredError(
      `acp: unknown agent "${agent}" in model "${trimmed}" (expected agy, goat, vibe or opencode)`
    );
  }
  return { agent: agent as AgentId, modelId };
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a command through PATH, then the agent's known install location. */
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string {
  if (command.includes('/')) return isExecutable(command) ? command : command;
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return command;
}

export function resolveAgentExecutable(spec: AgentSpec, env: NodeJS.ProcessEnv): string | undefined {
  if (spec.command.includes('/')) return isExecutable(spec.command) ? spec.command : undefined;
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, spec.command);
    if (isExecutable(candidate)) return candidate;
  }
  return isExecutable(spec.fallback) ? spec.fallback : undefined;
}

const modelFlagCache = new Map<string, boolean>();

/** Whether `agy acp --help` advertises `--model`; only then may a model id be passed. */
function supportsModelFlag(executable: string, env: NodeJS.ProcessEnv): boolean {
  const cached = modelFlagCache.get(executable);
  if (cached !== undefined) return cached;
  let supported = false;
  try {
    const help = spawnSync(executable, ['acp', '--help'], {
      env,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    supported = `${help.stdout ?? ''}`.includes('--model');
  } catch {
    supported = false;
  }
  modelFlagCache.set(executable, supported);
  return supported;
}

export interface AgentCommand {
  command: string;
  args: string[];
  spec: AgentSpec;
  /** Extra environment for the agent process (e.g. the OpenCode model id). */
  env?: Record<string, string>;
}

/** Build the spawn command for a parsed model, resolving the executable through PATH. */
export function buildAgentCommand(
  parsed: ParsedModel,
  env: NodeJS.ProcessEnv = process.env
): AgentCommand {
  const spec = AGENTS[parsed.agent];
  const executable = resolveAgentExecutable(spec, env);
  if (!executable) {
    throw new MisconfiguredError(
      `acp: "${spec.command}" was not found on PATH or at ${spec.fallback}`
    );
  }
  const args = [...spec.args];
  if (parsed.agent === 'agy' && parsed.modelId && supportsModelFlag(executable, env)) {
    args.push('--model', parsed.modelId);
  }
  // OpenCode reads its model from config; ~/.config/opencode/opencode.jsonc maps "model" to {env:OPENCODE_MODEL}.
  if (parsed.agent === 'opencode' && parsed.modelId) {
    return { command: executable, args, spec, env: { OPENCODE_MODEL: parsed.modelId } };
  }
  return { command: executable, args, spec };
}
