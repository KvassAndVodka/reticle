import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
} from '@agentclientprotocol/sdk';
import type { HarnessSpawnConfig } from './types.ts';

export type AcpUpdateListener = (text: string) => void;
export type AcpCloseListener = (error?: Error) => void;

export interface AcpClientOptions {
  startupTimeoutMs?: number;
}

const STDERR_TAIL_CHARS = 2048;
const EXIT_DETAILS_GRACE_MS = 250;
const SIGKILL_AFTER_MS = 2000;

/** ACP v1 client for one Harness child process, over stdio. */
export class AcpClient {
  private readonly config: HarnessSpawnConfig;
  private readonly startupTimeoutMs: number;
  private readonly updateListeners = new Set<AcpUpdateListener>();
  private readonly closeListeners = new Set<AcpCloseListener>();
  private child?: ChildProcess;
  private connection?: ClientConnection;
  /** Resolves with how the process ended, or why it never started. */
  private exited?: Promise<string>;
  /** Resolves with the diagnostic error once the connection or process is gone. */
  private disconnected?: Promise<Error>;
  private closing?: Promise<void>;
  private stderrTail = '';

  constructor(config: HarnessSpawnConfig, options: AcpClientOptions = {}) {
    this.config = config;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  }

  get isClosed(): boolean {
    return this.connection?.signal.aborted ?? false;
  }

  /** Spawn the Harness process and send ACP `initialize`. Leaves no process behind on failure. */
  async start(): Promise<void> {
    const connection = this.connect();
    try {
      const { protocolVersion } = await this.withStartupTimeout(
        connection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'reticle', version: '0.1.0' },
        }),
        'initialize',
      );
      if (protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(
          `Harness speaks ACP protocol version ${protocolVersion}, expected ${PROTOCOL_VERSION}`,
        );
      }
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  /**
   * Call ACP `session/new` for `cwd` and return the Harness's `acpSessionId`.
   * Leaves no process behind on failure.
   */
  async newSession(cwd: string): Promise<string> {
    const connection = this.requireConnection();
    try {
      const { sessionId } = await this.withStartupTimeout(
        connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }),
        'create a session',
      );
      return sessionId;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  /** Send a user-authored prompt turn via ACP `session/prompt`. Resolves when the turn ends. */
  async prompt(acpSessionId: string, text: string): Promise<void> {
    await this.withDiagnostics(
      this.requireConnection().agent.request(methods.agent.session.prompt, {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text }],
      }),
    );
  }

  /** Register a listener for streamed `agent_message_chunk` text updates. */
  onUpdate(listener: AcpUpdateListener): () => void {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  /** Register a listener that fires once if the Harness goes away without `close()`. */
  onClose(listener: AcpCloseListener): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /** Close the connection and terminate the Harness process. Safe to call more than once. */
  close(): Promise<void> {
    this.closing ??= this.terminate();
    return this.closing;
  }

  private connect(): ClientConnection {
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.config.env };
    delete env.RETICLE_TOKEN;

    const child = spawn(this.config.command, this.config.args ?? [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      cwd: this.config.cwd,
    });
    this.child = child;
    this.exited = new Promise((resolve) => {
      child.once('exit', (code, signal) =>
        resolve(signal ? `was killed by ${signal}` : `exited with code ${code}`),
      );
      child.once('error', (err) => resolve(`failed to start: ${err.message}`));
    });

    // A write to a dead Harness raises EPIPE here; the connection reports the failure.
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });

    const connection = client({ name: 'reticle' })
      .onNotification(methods.client.session.update, ({ params: { update } }) => {
        if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return;
        for (const listener of this.updateListeners) listener(update.content.text);
      })
      .connect(
        ndJsonStream(
          Writable.toWeb(child.stdin),
          // Node's web stream type and the global one differ only in typing.
          Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        ),
      );
    this.connection = connection;
    this.disconnected = this.watchDisconnect(
      connection,
      this.exited,
      once(child.stderr, 'close').catch(() => {}),
    );
    return connection;
  }

  private async watchDisconnect(
    connection: ClientConnection,
    exited: Promise<string>,
    stderrClosed: Promise<unknown>,
  ): Promise<Error> {
    await Promise.race([connection.closed, exited]);
    // stdout EOF, process exit and the last stderr output arrive in any order. Wait for all of
    // them, but not forever: a grandchild can hold the pipes open.
    await Promise.race([
      Promise.all([connection.closed, exited, stderrClosed]),
      delay(EXIT_DETAILS_GRACE_MS),
    ]);
    connection.close();

    // The fallback wins only if the process is still running without its connection.
    const reason = await Promise.race([exited, Promise.resolve('closed its ACP connection')]);
    const stderr = this.stderrTail.trim();
    const error = new Error(`Harness ${reason}${stderr ? `: ${stderr}` : ''}`);
    if (!this.closing) {
      for (const listener of this.closeListeners) listener(error);
    }
    return error;
  }

  /** `withDiagnostics`, but reject if the Harness does not answer within `startupTimeoutMs`. */
  private async withStartupTimeout<T>(request: Promise<T>, action: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Harness did not ${action} within ${this.startupTimeoutMs}ms`)),
        this.startupTimeoutMs,
      );
    });
    try {
      return await Promise.race([this.withDiagnostics(request), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Replace the SDK's bare "connection closed" rejection with the exit code and stderr. */
  private async withDiagnostics<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (err) {
      if (this.isClosed && this.disconnected) throw await this.disconnected;
      throw err;
    }
  }

  private requireConnection(): ClientConnection {
    if (!this.connection) throw new Error('AcpClient is not started');
    return this.connection;
  }

  private async terminate(): Promise<void> {
    this.connection?.close();
    if (!this.child) return;
    const child = this.child;
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), SIGKILL_AFTER_MS);
    await this.exited;
    clearTimeout(killTimer);
  }
}
