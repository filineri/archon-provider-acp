import type {
  CredentialStatus,
  IAgentProvider,
  ProviderCapabilities,
  ProviderChunk,
  ProviderDiagnostics,
  ProviderModelCatalog,
  ProviderStopReason,
  ResultChunk,
  SendQueryOptions,
  SystemPromptInput,
} from '@archon/provider-contract';
import { capabilities } from './descriptor';
import {
  AGENTS,
  AGENT_IDS,
  buildAgentCommand,
  parseModel,
  resolveAgentExecutable,
  resolveSessionModel,
  type AgentId,
} from './agents';
import {
  AcpClient,
  AcpIdleTimeoutError,
  AcpTimeoutError,
  AcpTransportError,
  withAbort,
} from './acp/client';
import { acpStopReason, contentText, toolOutput, usageTokens } from './acp/mapping';
import { agyQuotaFailure, classifyFailure } from './failure';
import { structuredOutputFromText, structuredOutputInstruction } from './structured';

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const INITIALIZE_TIMEOUT_MS = 30_000;
const SESSION_NEW_TIMEOUT_MS = 30_000;
const CREDENTIAL_TIMEOUT_MS = 10_000;
const DIAGNOSE_TIMEOUT_MS = 5_000;
const CANCEL_GRACE_MS = 5_000;
/** ACP / JSON-RPC code for a resource, such as a session, that does not exist. */
const RESOURCE_NOT_FOUND = -32002;

const INITIALIZE_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function instructionText(value: SystemPromptInput | undefined): string {
  if (value === undefined) return '';
  return Array.isArray(value) ? value.join('\n') : value;
}

function composePrompt(
  prompt: string,
  options: SendQueryOptions | undefined
): { text: string; schema?: Record<string, unknown> } {
  const instructions = instructionText(options?.systemPrompt) || options?.appendSystemPrompt || '';
  const schema =
    options?.outputFormat?.type === 'json_schema' ? options.outputFormat.schema : undefined;
  const parts: string[] = [];
  if (instructions.trim()) parts.push(`## Instructions\n${instructions.trim()}`);
  parts.push(prompt);
  if (schema) parts.push(structuredOutputInstruction(schema));
  return { text: parts.join('\n\n'), schema };
}

class ChunkQueue implements AsyncIterable<ProviderChunk> {
  private readonly items: ProviderChunk[] = [];
  private readonly waiters: ((result: IteratorResult<ProviderChunk>) => void)[] = [];
  private ended = false;

  push(chunk: ProviderChunk): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: chunk, done: false });
    else this.items.push(chunk);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  next(): Promise<IteratorResult<ProviderChunk>> {
    const item = this.items.shift();
    if (item) return Promise.resolve({ value: item, done: false });
    if (this.ended) return Promise.resolve({ value: undefined, done: true });
    return new Promise(resolve => {
      this.waiters.push(resolve);
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<ProviderChunk> {
    return {
      next: () => this.next(),
    };
  }
}

class AcpTurn {
  private client: AcpClient | undefined;
  private sessionId: string | undefined;
  private cancelled = false;
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;
  private replaying = false;
  private messageBlock = '';
  private thoughtBlock = '';
  private assistantText = '';
  private lastMessageChunk = '';
  private readonly startedTools = new Set<string>();
  private readonly openTools = new Set<string>();

  constructor(
    private readonly options: {
      queue: ChunkQueue;
      command: string;
      args: string[];
      cwd: string;
      env: NodeJS.ProcessEnv;
      prompt: string;
      schema?: Record<string, unknown>;
      idleTimeoutMs: number;
      sessionModel?: string;
      agy?: boolean;
      resumeSessionId?: string;
    }
  ) {}

  /** Ask the agent to cancel; stop its process tree if it does not answer within the grace window. */
  async cancel(): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    if (!this.client) return;
    if (this.sessionId) {
      try {
        await this.client.notify('session/cancel', { sessionId: this.sessionId });
      } catch {
        // the transport may already be gone
      }
      this.cancelTimer = setTimeout(() => {
        this.client?.killGroup('SIGKILL');
      }, CANCEL_GRACE_MS);
    } else {
      this.client.killGroup('SIGKILL');
    }
  }

  async run(): Promise<void> {
    let client: AcpClient | undefined;
    try {
      client = new AcpClient({
        command: this.options.command,
        args: this.options.args,
        cwd: this.options.cwd,
        env: this.options.env,
        idleTimeoutMs: this.options.idleTimeoutMs,
        onNotification: (method, params) => {
          this.onNotification(method, params);
        },
        onRequest: async (method, params) => await this.onRequest(method, params),
        onIdle: () => {
          client?.abortWith(new AcpIdleTimeoutError(this.options.idleTimeoutMs));
        },
      });
      this.client = client;
      if (this.cancelled) return;

      const initialized = asRecord(
        await client.request('initialize', INITIALIZE_PARAMS, INITIALIZE_TIMEOUT_MS)
      );
      if (this.cancelled) return;

      const opened = this.options.resumeSessionId
        ? await this.resumeSession(client, initialized, this.options.resumeSessionId)
        : await this.newSession(client);
      if (this.cancelled) return;
      if (!opened) {
        this.pushSessionNotFound();
        await this.shutdown();
        if (!this.cancelled) this.options.queue.push({ type: 'settled' });
        return;
      }
      const { sessionId, created } = opened;
      this.sessionId = sessionId;
      this.options.queue.push({ type: 'session', sessionId });

      if (this.options.sessionModel) {
        const modelId = resolveSessionModel(this.options.sessionModel, created);
        await client.request('session/set_model', { sessionId, modelId }, SESSION_NEW_TIMEOUT_MS);
        if (this.cancelled) return;
      }

      const response = asRecord(
        await client.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: this.options.prompt }],
        })
      );
      if (this.cancelled) return;
      const stopReason = acpStopReason(response?.stopReason);
      if (stopReason === 'cancelled') {
        this.cancelled = true;
        return;
      }
      this.pushResult(response, stopReason);
      await this.shutdown();
      if (!this.cancelled) this.options.queue.push({ type: 'settled' });
    } catch (error) {
      if (this.cancelled) return;
      this.pushFailure(error);
      await this.shutdown();
      if (!this.cancelled) this.options.queue.push({ type: 'settled' });
    } finally {
      this.dispose();
    }
  }

  private async newSession(
    client: AcpClient
  ): Promise<{ sessionId: string; created: Record<string, unknown> | undefined }> {
    const created = asRecord(
      await client.request('session/new', { cwd: this.options.cwd, mcpServers: [] }, SESSION_NEW_TIMEOUT_MS)
    );
    const sessionId = created?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('agent session/new returned no sessionId');
    }
    return { sessionId, created };
  }

  /**
   * Reopen an earlier session before any model work. Undefined means this agent cannot continue
   * it: the agent does not offer resume or load, or it answered "resource not found" (-32002).
   * The engine then retries once on a fresh session. Any other error is a real failure.
   */
  private async resumeSession(
    client: AcpClient,
    initialized: Record<string, unknown> | undefined,
    sessionId: string
  ): Promise<{ sessionId: string; created: Record<string, unknown> | undefined } | undefined> {
    const agent = asRecord(initialized?.agentCapabilities);
    const method = asRecord(asRecord(agent?.sessionCapabilities)?.resume)
      ? 'session/resume'
      : agent?.loadSession === true
        ? 'session/load'
        : undefined;
    if (!method) return undefined;
    // session/load replays the old conversation as updates: they belong to the earlier turn.
    this.replaying = true;
    try {
      const created = asRecord(
        await client.request(method, { sessionId, cwd: this.options.cwd, mcpServers: [] }, SESSION_NEW_TIMEOUT_MS)
      );
      return { sessionId, created };
    } catch (error) {
      if (asRecord(error)?.code === RESOURCE_NOT_FOUND) return undefined;
      throw error;
    } finally {
      this.replaying = false;
    }
  }

  private pushSessionNotFound(): void {
    this.options.queue.push({
      type: 'result',
      isError: true,
      sessionNotFound: true,
      failure: { class: 'unknown', evidence: 'the agent cannot continue this session' },
    });
  }

  dispose(): void {
    if (this.cancelTimer) clearTimeout(this.cancelTimer);
    this.cancelTimer = undefined;
    this.client?.dispose();
  }

  private pushResult(response: Record<string, unknown> | undefined, stopReason?: ProviderStopReason): void {
    this.flushText();
    this.closeOpenTools();
    const result: ResultChunk = { type: 'result', ...(this.sessionId ? { sessionId: this.sessionId } : {}) };
    if (this.assistantText) result.text = this.assistantText;
    if (stopReason) result.stopReason = stopReason;
    const { tokens } = usageTokens(response?.usage);
    if (tokens) result.tokens = tokens;
    if (stopReason === 'refusal') {
      result.isError = true;
      result.failure = { class: 'unknown', evidence: 'stopReason: refusal' };
    }
    const quota = this.options.agy ? agyQuotaFailure(this.lastMessageChunk) : undefined;
    if (quota) {
      result.isError = true;
      result.failure = quota;
    } else if (this.options.schema && this.assistantText) {
      const output = structuredOutputFromText(this.assistantText, this.options.schema);
      if (output !== undefined) result.structuredOutput = output;
    }
    this.options.queue.push(result);
  }

  private pushFailure(error: unknown): void {
    this.flushText();
    this.closeOpenTools();
    const result: ResultChunk = {
      type: 'result',
      isError: true,
      failure: classifyFailure(error),
    };
    if (this.assistantText) result.text = this.assistantText;
    this.options.queue.push(result);
  }

  private async shutdown(): Promise<void> {
    if (!this.client) return;
    this.client.closeInput();
    let exited = await this.client.waitForExit(3_000);
    if (!exited && !this.cancelled) {
      this.client.killGroup('SIGTERM');
      exited = await this.client.waitForExit(1_500);
    }
    if (!exited) {
      this.client.killGroup('SIGKILL');
      await this.client.waitForExit(1_000);
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (this.replaying) return;
    if (method !== 'session/update') {
      this.options.queue.push({ type: 'heartbeat' });
      return;
    }
    const update = asRecord(asRecord(params)?.update);
    if (!update) {
      this.options.queue.push({ type: 'heartbeat' });
      return;
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = contentText(update.content);
        if (text) {
          this.assistantText += text;
          this.lastMessageChunk = text;
          this.messageBlock += text;
        }
        return;
      }
      case 'agent_thought_chunk': {
        const text = contentText(update.content);
        if (text) this.thoughtBlock += text;
        return;
      }
      case 'tool_call':
        this.flushText();
        this.startTool(update);
        return;
      case 'tool_call_update':
        this.updateTool(update);
        return;
      default:
        this.options.queue.push({ type: 'heartbeat' });
    }
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (method === 'session/request_permission') {
      const options = asRecord(params)?.options;
      const list = Array.isArray(options) ? options : [];
      const allowAlways = list.find(option => asRecord(option)?.kind === 'allow_always');
      const allowOnce = list.find(option => asRecord(option)?.kind === 'allow_once');
      const chosen = asRecord(allowAlways) ?? asRecord(allowOnce);
      const optionId = chosen?.optionId;
      if (typeof optionId === 'string') {
        return { outcome: { outcome: 'selected', optionId } };
      }
      return { outcome: { outcome: 'cancelled' } };
    }
    throw new Error(`Unsupported method: ${method}`);
  }

  private flushText(): void {
    if (this.thoughtBlock) {
      this.options.queue.push({ type: 'agent_thought_chunk', text: this.thoughtBlock });
      this.thoughtBlock = '';
    }
    if (this.messageBlock) {
      this.options.queue.push({ type: 'agent_message_chunk', text: this.messageBlock });
      this.messageBlock = '';
    }
  }

  private startTool(update: Record<string, unknown>): void {
    const id = update.toolCallId;
    if (typeof id !== 'string' || !id || this.startedTools.has(id)) return;
    this.startedTools.add(id);
    this.openTools.add(id);
    const title = typeof update.title === 'string' && update.title ? update.title : undefined;
    const name =
      typeof update.name === 'string' && update.name ? update.name : (title ?? 'tool');
    const call: Extract<ProviderChunk, { type: 'tool_call' }> = {
      type: 'tool_call',
      toolCallId: id,
      name,
    };
    if (title) call.title = title;
    if (update.rawInput !== undefined) {
      call.rawInput = update.rawInput as Extract<ProviderChunk, { type: 'tool_call' }>['rawInput'];
    }
    this.options.queue.push(call);
  }

  private updateTool(update: Record<string, unknown>): void {
    const id = update.toolCallId;
    if (typeof id !== 'string' || !this.openTools.has(id)) return;
    const status = update.status;
    if (status !== 'completed' && status !== 'failed') return;
    this.openTools.delete(id);
    const output = toolOutput(update);
    const chunk: Extract<ProviderChunk, { type: 'tool_call_update' }> = {
      type: 'tool_call_update',
      toolCallId: id,
      status,
      ...output,
    };
    this.options.queue.push(chunk);
  }

  private closeOpenTools(): void {
    for (const id of [...this.openTools]) {
      this.options.queue.push({ type: 'tool_call_update', toolCallId: id, status: 'cancelled' });
    }
    this.openTools.clear();
  }
}

export interface AcpProviderOptions {
  env?: NodeJS.ProcessEnv;
  idleTimeoutMs?: number;
}

export class AcpProvider implements IAgentProvider {
  private readonly env: NodeJS.ProcessEnv;
  private readonly idleTimeoutMs: number;

  constructor(options: AcpProviderOptions = {}) {
    this.env = options.env ?? process.env;
    const fromEnv = Number(process.env.ACP_IDLE_TIMEOUT_MS);
    this.idleTimeoutMs =
      options.idleTimeoutMs ??
      (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_IDLE_TIMEOUT_MS);
  }

  getType(): string {
    return 'acp';
  }

  getCapabilities(): ProviderCapabilities {
    return capabilities;
  }

  async listModels(
    request: Parameters<IAgentProvider['listModels']>[0]
  ): Promise<ProviderModelCatalog> {
    // The agents sign in on the host, so a stored user credential connects nothing here.
    if (request.scope === 'user') return { state: 'not_connected' };
    return {
      state: 'models',
      models: AGENT_IDS.map(id => ({ id, label: AGENTS[id].label })),
    };
  }

  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): Promise<ProviderDiagnostics> {
    const checks: ProviderDiagnostics['checks'] = [];
    for (const id of AGENT_IDS) {
      const spec = AGENTS[id];
      const label = `${spec.label} (${id})`;
      if (request.signal.aborted) {
        checks.push({ id: `agent-${id}`, label, status: 'skip', message: 'diagnosis cancelled' });
        continue;
      }
      const executable = resolveAgentExecutable(spec, this.env);
      if (!executable) {
        checks.push({
          id: `agent-${id}`,
          label,
          status: 'fail',
          message: `executable "${spec.command}" not found on PATH or at ${spec.fallback}`,
          remedy: `Install ${spec.command} or add it to PATH`,
        });
        continue;
      }
      let client: AcpClient;
      client = new AcpClient({
        command: executable,
        args: spec.args,
        cwd: process.cwd(),
        env: this.env,
        idleTimeoutMs: DIAGNOSE_TIMEOUT_MS,
        onNotification: () => {},
        onRequest: async (method: string) => {
          throw new Error(`Unsupported method: ${method}`);
        },
        onIdle: () => {
          client.abortWith(new AcpIdleTimeoutError(DIAGNOSE_TIMEOUT_MS));
        },
      });
      try {
        await withAbort(client.request('initialize', INITIALIZE_PARAMS, DIAGNOSE_TIMEOUT_MS), request.signal);
        checks.push({ id: `agent-${id}`, label, status: 'ok', message: 'answered ACP initialize' });
      } catch (error) {
        const detail =
          error instanceof AcpTimeoutError || error instanceof AcpIdleTimeoutError
            ? 'initialize timed out'
            : 'initialize failed';
        checks.push({
          id: `agent-${id}`,
          label,
          status: 'fail',
          message: detail,
          remedy: `Run "${spec.command}" and sign in`,
        });
      } finally {
        client.dispose();
      }
    }
    return { checks };
  }

  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    const assistantModel =
      typeof request.assistantConfig?.model === 'string' ? request.assistantConfig.model : undefined;
    let command: { command: string; args: string[] };
    try {
      command = buildAgentCommand(parseModel(request.model ?? assistantModel), this.env);
    } catch {
      return { state: 'not_checked', source: 'native' };
    }
    let client: AcpClient;
    client = new AcpClient({
      command: command.command,
      args: command.args,
      cwd: request.cwd ?? process.cwd(),
      env: this.env,
      idleTimeoutMs: CREDENTIAL_TIMEOUT_MS,
      onNotification: () => {},
      onRequest: async (method: string) => {
        throw new Error(`Unsupported method: ${method}`);
      },
      onIdle: () => {
        client.abortWith(new AcpIdleTimeoutError(CREDENTIAL_TIMEOUT_MS));
      },
    });
    try {
      // ACP initialize only: never session/new, so checking never spends on a model turn.
      await withAbort(
        client.request('initialize', INITIALIZE_PARAMS, CREDENTIAL_TIMEOUT_MS),
        request.signal
      );
      return { state: 'usable', source: 'native' };
    } catch (error) {
      if (request.signal.aborted) return { state: 'not_checked', source: 'native' };
      if (error instanceof AcpTimeoutError || error instanceof AcpIdleTimeoutError) {
        return { state: 'not_checked', source: 'native' };
      }
      if (error instanceof AcpTransportError && error.code === 'ENOENT') {
        return { state: 'not_connected', source: 'native' };
      }
      return { state: 'not_connected', source: 'native' };
    } finally {
      client.dispose();
    }
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options?: SendQueryOptions
  ): AsyncGenerator<ProviderChunk> {
    let command: { command: string; args: string[]; env?: Record<string, string>; sessionModel?: string };
    try {
      const parsed = parseModel(options?.model);
      command = buildAgentCommand(parsed, this.env);
    } catch (error) {
      yield* this.failureStream(error);
      return;
    }

    const { text, schema } = composePrompt(prompt, options);
    const queue = new ChunkQueue();
    const turn = new AcpTurn({
      queue,
      command: command.command,
      args: command.args,
      cwd,
      env: command.env ? { ...this.env, ...command.env } : this.env,
      prompt: text,
      schema,
      idleTimeoutMs: this.idleTimeoutMs,
      sessionModel: command.sessionModel,
      agy: parseModel(options?.model).agent === 'agy',
      resumeSessionId,
    });

    const signal = options?.abortSignal;
    const onAbort = (): void => {
      void turn.cancel();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    void turn.run().finally(() => {
      queue.end();
    });

    try {
      for await (const chunk of queue) yield chunk;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      turn.dispose();
      queue.end();
    }
  }

  private async *failureStream(error: unknown): AsyncGenerator<ProviderChunk> {
    const result: ResultChunk = {
      type: 'result',
      isError: true,
      failure: classifyFailure(error),
    };
    yield result;
    yield { type: 'settled' };
  }
}

export function createProvider(options: AcpProviderOptions = {}): AcpProvider {
  return new AcpProvider(options);
}

export type { AgentId };
