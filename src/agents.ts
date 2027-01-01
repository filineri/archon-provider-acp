import { accessSync, constants, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export type AgentId = 'agy' | 'goat' | 'vibe' | 'opencode' | 'atomcode';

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
  atomcode: {
    id: 'atomcode',
    command: 'atomcode',
    args: ['acp'],
    fallback: join(homedir(), '.local/bin/atomcode'),
    label: 'AtomCode',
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
    throw new MisconfiguredError('acp: run config "model" is required (agy, goat, vibe, opencode, atomcode, or <agent>/<model-id>)');
  }
  const slash = trimmed.indexOf('/');
  const agent = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const modelId = slash === -1 ? undefined : trimmed.slice(slash + 1) || undefined;
  if (!Object.hasOwn(AGENTS, agent)) {
    throw new MisconfiguredError(
      `acp: unknown agent "${agent}" in model "${trimmed}" (expected agy, goat, vibe, opencode or atomcode)`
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
  /**
   * Model to select over ACP after session/new (agy and atomcode have no `acp --model` flag:
   * without this the requested model is silently dropped and the agent runs its default model).
   */
  sessionModel?: string;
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
  let sessionModel: string | undefined;
  if (parsed.agent === 'agy' && parsed.modelId) {
    if (supportsModelFlag(executable, env)) args.push('--model', parsed.modelId);
    else sessionModel = parsed.modelId;
  }
  if (parsed.agent === 'atomcode') sessionModel = parsed.modelId;
  // OpenCode reads its model from config; ~/.config/opencode/opencode.jsonc maps "model" to {env:OPENCODE_MODEL}.
  if (parsed.agent === 'opencode' && parsed.modelId) {
    return { command: executable, args, spec, env: { OPENCODE_MODEL: parsed.modelId } };
  }
  return sessionModel ? { command: executable, args, spec, sessionModel } : { command: executable, args, spec };
}

/**
 * Resolve a requested model (id such as "claude-sonnet-5-5-medium" or display name such as
 * "Claude Sonnet 5.5 (Medium)") against the models a session/new response offers. Fails closed:
 * running the agent's default model instead of the one asked for spends the wrong quota.
 */
export function resolveSessionModel(requested: string, sessionNew: unknown): string {
  const models = (sessionNew as { models?: { availableModels?: unknown } } | undefined)?.models?.availableModels;
  const list = Array.isArray(models) ? (models as Array<{ modelId?: unknown; name?: unknown }>) : [];
  const want = requested.trim().toLowerCase();
  const hit = list.find(
    m =>
      typeof m?.modelId === 'string' &&
      (m.modelId.toLowerCase() === want || (typeof m.name === 'string' && m.name.toLowerCase() === want))
  );
  if (!hit) {
    const offered = list.map(m => String(m?.name ?? m?.modelId)).join(', ') || 'none';
    throw new MisconfiguredError(`acp: model "${requested}" is not offered by this session (available: ${offered})`);
  }
  return hit.modelId as string;
}

/**
 * The ACP request that selects a model in a new session. Agents that list `models` take
 * session/set_model; agents that offer a `model` config option instead (atomcode) take
 * session/set_config_option. Both fail closed when the model is not offered.
 */
export function sessionModelRequest(
  requested: string,
  sessionNew: unknown
): { method: string; params: Record<string, string> } {
  const session = sessionNew as { models?: unknown; configOptions?: unknown } | undefined;
  const configOptions = Array.isArray(session?.configOptions)
    ? (session.configOptions as Array<{ id?: unknown; category?: unknown; options?: unknown }>)
    : [];
  const option = session?.models ? undefined : configOptions.find(o => o?.category === 'model');
  if (typeof option?.id !== 'string') {
    return { method: 'session/set_model', params: { modelId: resolveSessionModel(requested, sessionNew) } };
  }
  const choices = Array.isArray(option.options)
    ? (option.options as Array<{ value?: unknown; name?: unknown }>)
    : [];
  const availableModels = choices.map(choice => ({ modelId: choice?.value, name: choice?.name }));
  const value = resolveSessionModel(requested, { models: { availableModels } });
  return { method: 'session/set_config_option', params: { configId: option.id, value } };
}
