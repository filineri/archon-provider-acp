import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  ClientSideConnection,
  ndJsonStream,
  type Client,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk';

export class AcpTransportError extends Error {
  constructor(
    message: string,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'AcpTransportError';
  }
}

export class AcpExitError extends Error {
  constructor(
    public readonly exitCode: number | null,
    public readonly signal: NodeJS.Signals | null
  ) {
    super(`agent exited (code ${String(exitCode)}, signal ${String(signal)})`);
    this.name = 'AcpExitError';
  }
}

export class AcpTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpTimeoutError';
  }
}

export class AcpIdleTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`agent emitted nothing for ${String(timeoutMs)} ms`);
    this.name = 'AcpIdleTimeoutError';
  }
}

export interface AcpClientOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  idleTimeoutMs: number;
  /** A `session/update` notification. */
  onNotification(method: string, params: unknown): void;
  /** A request from the agent. Only `session/request_permission` is answered. */
  onRequest(method: string, params: unknown): Promise<unknown>;
  onIdle(): void;
}

/**
 * ACP v1 client built on `@agentclientprotocol/sdk`: newline-delimited JSON-RPC over the
 * child's stdio, with the process-group, idle-watchdog and cancellation policy Archon needs.
 */
export class AcpClient {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: ClientSideConnection;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private exited = false;
  private exitWaiters: (() => void)[] = [];
  private abortError: Error | undefined;
  private readonly cancellations = new Set<(error: Error) => void>();

  constructor(private readonly options: AcpClientOptions) {
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    // Discard stderr: it may carry prompts or credentials, and the host withholds it anyway.
    this.child.stderr.on('data', () => {});
    this.child.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code;
      this.abortAll(new AcpTransportError(`agent process error: ${error.message}`, code));
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      for (const waiter of this.exitWaiters.splice(0)) waiter();
      this.abortAll(new AcpExitError(code, signal));
    });

    const tap = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        this.resetIdle();
        controller.enqueue(chunk);
      },
    });
    const readable = (Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>).pipeThrough(tap);
    const writable = Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>;
    const client: Client = {
      requestPermission: (params: RequestPermissionRequest): Promise<RequestPermissionResponse> =>
        this.options.onRequest('session/request_permission', params) as Promise<RequestPermissionResponse>,
      sessionUpdate: async (params: SessionNotification): Promise<void> => {
        this.options.onNotification('session/update', params);
      },
    };
    this.connection = new ClientSideConnection(() => client, ndJsonStream(writable, readable));
    this.resetIdle();
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  async request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.abortError) throw this.abortError;
    const pending = this.connection.request(method, params);
    return await this.race(pending, timeoutMs, method);
  }

  async notify(method: string, params: unknown): Promise<void> {
    if (this.abortError) return;
    await this.connection.notify(method, params);
  }

  /** Close stdin, letting a well-behaved agent exit on EOF. */
  closeInput(): void {
    try {
      this.child.stdin.end();
    } catch {
      // already gone
    }
  }

  /** Reject pending work with a synthetic error, then stop the process tree. */
  abortWith(error: Error): void {
    this.abortAll(error);
    this.killGroup();
  }

  killGroup(signal: NodeJS.Signals = 'SIGKILL'): void {
    if (this.exited) return;
    const pid = this.child.pid;
    if (pid !== undefined && process.platform !== 'win32') {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // fall through to killing the direct child
      }
    }
    try {
      this.child.kill(signal);
    } catch {
      // already gone
    }
  }

  async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.exited) return true;
    return await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        const index = this.exitWaiters.indexOf(waiter);
        if (index !== -1) this.exitWaiters.splice(index, 1);
        resolve(false);
      }, timeoutMs);
      const waiter = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      this.exitWaiters.push(waiter);
    });
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.abortAll(new AcpTransportError('agent connection disposed'));
    if (!this.exited) this.killGroup();
  }

  private race<T>(promise: Promise<T>, timeoutMs: number | undefined, method: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        this.cancellations.delete(cancel);
        if (timer) clearTimeout(timer);
        action();
      };
      const cancel = (error: Error): void => {
        finish(() => reject(error));
      };
      this.cancellations.add(cancel);
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(() => reject(new AcpTimeoutError(`${method} did not answer within ${String(timeoutMs)} ms`)));
        }, timeoutMs);
      }
      promise.then(
        value => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error))
      );
    });
  }

  private abortAll(error: Error): void {
    this.abortError ??= error;
    for (const cancel of [...this.cancellations]) cancel(this.abortError);
  }

  private resetIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.options.onIdle();
    }, this.options.idleTimeoutMs);
  }
}

/** Race a promise against an abort signal. */
export async function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = (): void => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}
