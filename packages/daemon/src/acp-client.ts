import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type LoadSessionResponse,
  type McpCapabilities,
  type McpServer,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionModeState,
} from '@agentclientprotocol/sdk';
import type { HarnessSpawnConfig } from './types.ts';

export type AcpUpdateListener = (text: string) => void;
export type AcpCloseListener = (error?: Error) => void;
export type AcpModeListener = (modeId: string) => void;
/** `missingContent`: the Harness asks for feedback on a Plan, but did not send its text. */
export type AcpPlanListener = (event: { plan?: string; missingContent?: boolean }) => void;

export interface PermissionRequest {
  title: string;
  /** The Markdown Plan, when the Harness asks to leave plan mode. Unset for any other request. */
  plan?: string;
  toolKind?: string;
  rawInput?: unknown;
  locations?: string[];
  /** The Harness offers `allow_once`. Without it, the user has nothing to approve. */
  canApprove: boolean;
}

/**
 * Never `allow_always`: one approval must not stop later requests from reaching the user.
 * `cancelled` is the answer ACP requires for a turn that the client cancelled.
 */
export type PermissionDecision = 'allow_once' | 'reject_once' | 'cancelled';
/** `signal` aborts when the Harness withdraws the request or the connection closes. */
export type PermissionHandler = (
  request: PermissionRequest,
  signal: AbortSignal,
) => PermissionDecision | Promise<PermissionDecision>;

export interface AcpClientOptions {
  startupTimeoutMs?: number;
  /** For `session/load`, which replays the whole conversation. */
  loadTimeoutMs?: number;
}

export type AuthStatus = 'authenticated' | 'unauthenticated' | 'unknown';

export interface OpenedSession {
  modes?: SessionModeState;
  /** Names of the MCP servers left out, because the Harness does not support their transport. */
  skippedMcpServers: string[];
}

const STDERR_TAIL_CHARS = 2048;
const EXIT_DETAILS_GRACE_MS = 250;
const SIGKILL_AFTER_MS = 2000;
/** Short, because it holds up a new Session and only leads to a warning. */
const AUTH_STATUS_TIMEOUT_MS = 3000;
/** ACP's JSON-RPC error code for "Authentication required". */
const AUTH_REQUIRED = -32000;
const CANCELLED: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };

function planOf({ toolCall }: RequestPermissionRequest): string | undefined {
  if (toolCall.kind !== 'switch_mode') return;
  const text = (toolCall.content ?? [])
    .flatMap((item) => (item.type === 'content' && item.content.type === 'text' ? [item.content.text] : []))
    .join('\n\n');
  if (text.trim()) return text;
  const plan = (toolCall.rawInput as { plan?: unknown } | null | undefined)?.plan;
  return typeof plan === 'string' && plan.trim() ? plan : undefined;
}

/** The event for a Plan that agy writes as an artifact. It then ends its turn instead of asking. */
function planEventOf(rawInput: unknown): Parameters<AcpPlanListener>[0] | undefined {
  const input = rawInput as
    | { Content?: unknown; ArtifactMetadata?: { RequestFeedback?: unknown } | null }
    | null
    | undefined;
  if (input?.ArtifactMetadata?.RequestFeedback !== true) return;
  const { Content: plan } = input;
  return typeof plan === 'string' && plan.trim() ? { plan } : { missingContent: true };
}

function describePermission(request: RequestPermissionRequest): PermissionRequest {
  const { name, title, kind, rawInput, locations } = request.toolCall;
  const plan = planOf(request);
  const entersPlanMode = plan === undefined && (name === 'EnterPlanMode' || title === 'EnterPlanMode');
  return {
    // A rejection does not stop Claude: it then starts to implement without a Plan.
    title: entersPlanMode
      ? 'Enter plan mode (reject to start implementing now)'
      : (title ?? kind ?? 'unknown action'),
    plan,
    toolKind: kind ?? undefined,
    rawInput: rawInput ?? undefined,
    locations: locations?.length ? locations.map(({ path }) => path) : undefined,
    canApprove: request.options.some((option) => option.kind === 'allow_once'),
  };
}

/** ACP v1 client for one Harness child process, over stdio. */
export class AcpClient {
  private readonly config: HarnessSpawnConfig;
  private readonly startupTimeoutMs: number;
  private readonly loadTimeoutMs: number;
  private readonly updateListeners = new Set<AcpUpdateListener>();
  private readonly closeListeners = new Set<AcpCloseListener>();
  private readonly modeListeners = new Set<AcpModeListener>();
  private readonly planListeners = new Set<AcpPlanListener>();
  private permissionHandler?: PermissionHandler;
  private child?: ChildProcess;
  private connection?: ClientConnection;
  /** Resolves with how the process ended, or why it never started. */
  private exited?: Promise<string>;
  /** Resolves with the diagnostic error once the connection or process is gone. */
  private disconnected?: Promise<Error>;
  private closing?: Promise<void>;
  private stderrTail = '';
  private canLoadSession = false;
  private mcpCapabilities: McpCapabilities = {};
  /** While `session/load` is in flight, mode updates and Plans are history, not news. */
  private isLoading = false;

  constructor(config: HarnessSpawnConfig, options: AcpClientOptions = {}) {
    this.config = config;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
    this.loadTimeoutMs = options.loadTimeoutMs ?? 60_000;
  }

  /** Whether the Harness offers `session/load`. False until `start()` resolves. */
  get supportsLoadSession(): boolean {
    return this.canLoadSession;
  }

  get isClosed(): boolean {
    return this.connection?.signal.aborted ?? false;
  }

  /** Spawn the Harness process and send ACP `initialize`. Leaves no process behind on failure. */
  async start(): Promise<void> {
    const connection = this.connect();
    try {
      const { protocolVersion, agentCapabilities } = await this.withTimeout(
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
      this.canLoadSession = agentCapabilities?.loadSession ?? false;
      this.mcpCapabilities = agentCapabilities?.mcpCapabilities ?? {};
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  /**
   * Call ACP `session/new` for `cwd` and return the Harness's session id, and its modes if it has any.
   * Leaves no process behind on failure.
   */
  async newSession(cwd: string, mcpServers: McpServer[] = []): Promise<OpenedSession & { sessionId: string }> {
    const connection = this.requireConnection();
    const { supported, skippedMcpServers } = this.filterMcpServers(mcpServers);
    try {
      const { sessionId, modes } = await this.withTimeout(
        connection.agent.request(methods.agent.session.new, { cwd, mcpServers: supported }),
        'create a session',
      );
      return { sessionId, modes: modes ?? undefined, skippedMcpServers };
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  /**
   * Ask whether the user is signed in. `unknown` when the Harness cannot tell. Reads only `state`:
   * the answer can also hold an email address, which must not reach a log or the UI.
   */
  async checkAuthStatus(): Promise<AuthStatus> {
    try {
      const { state } = await this.withTimeout(
        this.requireConnection().agent.request(methods.agent.auth.status, {}),
        'report its sign-in',
        AUTH_STATUS_TIMEOUT_MS,
      );
      return state === 'authenticated' || state === 'unauthenticated' ? state : 'unknown';
    } catch (err) {
      if (this.isClosed) throw err;
      return 'unknown';
    }
  }

  /**
   * Call ACP `session/load` to continue an earlier session. The Harness first streams its whole
   * conversation again. Leaves no process behind on failure.
   */
  async loadSession(acpSessionId: string, cwd: string, mcpServers: McpServer[] = []): Promise<OpenedSession> {
    const connection = this.requireConnection();
    const { supported, skippedMcpServers } = this.filterMcpServers(mcpServers);
    this.isLoading = true;
    try {
      // The SDK also lets a Harness answer without a result.
      const response: LoadSessionResponse | null = await this.withTimeout(
        connection.agent.request(methods.agent.session.load, {
          sessionId: acpSessionId,
          cwd,
          mcpServers: supported,
        }),
        'load the session',
        this.loadTimeoutMs,
      );
      return { modes: response?.modes ?? undefined, skippedMcpServers };
    } catch (err) {
      await this.close();
      throw err;
    } finally {
      this.isLoading = false;
    }
  }

  /** Switch the session mode. ACP may replace modes with config options; keep that change in here. */
  async setMode(acpSessionId: string, modeId: string): Promise<void> {
    await this.withTimeout(
      this.requireConnection().agent.request(methods.agent.session.setMode, {
        sessionId: acpSessionId,
        modeId,
      }),
      `switch to ${modeId} mode`,
    );
    // Claude's adapter does not send `current_mode_update` for a mode the client asked for.
    this.notifyMode(modeId);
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

  /** Ask the Harness to stop the current turn. `prompt()` still settles only when the turn ends. */
  async cancel(acpSessionId: string): Promise<void> {
    await this.requireConnection().agent.notify(methods.agent.session.cancel, { sessionId: acpSessionId });
  }

  /** Register a listener for streamed `agent_message_chunk` text updates. */
  onUpdate(listener: AcpUpdateListener): () => void {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  /** Register a listener for mode changes, made by `setMode` or by the Harness itself. */
  onModeChange(listener: AcpModeListener): () => void {
    this.modeListeners.add(listener);
    return () => {
      this.modeListeners.delete(listener);
    };
  }

  /** Register a listener for Plans that do not block the turn. Never called for replayed ones. */
  onPlan(listener: AcpPlanListener): () => void {
    this.planListeners.add(listener);
    return () => {
      this.planListeners.delete(listener);
    };
  }

  /**
   * Set the one handler that decides permission requests. The Harness waits until it settles.
   * Without a handler, or when the connection goes away first, the request is cancelled.
   */
  onPermissionRequest(handler: PermissionHandler): void {
    this.permissionHandler = handler;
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
    for (const key of ['RETICLE_TOKEN', 'RETICLE_EXIT_ON_STDIN_CLOSE', ...(this.config.unsetEnv ?? [])]) {
      delete env[key];
    }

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
        if (update.sessionUpdate === 'current_mode_update' && !this.isLoading) {
          this.notifyMode(update.currentModeId);
        }
        if (
          (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
          !this.isLoading
        ) {
          const event = planEventOf(update.rawInput);
          if (event) for (const listener of this.planListeners) listener(event);
        }
        if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return;
        for (const listener of this.updateListeners) listener(update.content.text);
      })
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
        this.decidePermission(params, signal),
      )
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

  /** ACP requires every Harness to support stdio. The other transports are optional. */
  private filterMcpServers(servers: McpServer[]): { supported: McpServer[]; skippedMcpServers: string[] } {
    const isSupported = (server: McpServer) => !('type' in server) || this.mcpCapabilities[server.type] === true;
    return {
      supported: servers.filter(isSupported),
      skippedMcpServers: servers.filter((server) => !isSupported(server)).map(({ name }) => name),
    };
  }

  private notifyMode(modeId: string): void {
    for (const listener of this.modeListeners) listener(modeId);
  }

  private async decidePermission(
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (!this.permissionHandler || signal.aborted) return CANCELLED;
    const aborted = new Promise<undefined>((resolve) => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    const decision = await Promise.race([
      this.permissionHandler(describePermission(request), signal),
      aborted,
    ]);
    const option = request.options.find(({ kind }) => kind === decision);
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : CANCELLED;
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

  /** `withDiagnostics`, but reject if the Harness does not answer in time. */
  private async withTimeout<T>(
    request: Promise<T>,
    action: string,
    timeoutMs = this.startupTimeoutMs,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Harness did not ${action} within ${timeoutMs}ms`)),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([this.withDiagnostics(request), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Replace the SDK's bare "connection closed" rejection with the exit code and stderr, and
   * "Authentication required" with what to do about it.
   */
  private async withDiagnostics<T>(request: Promise<T>): Promise<T> {
    try {
      return await request;
    } catch (err) {
      if (this.isClosed && this.disconnected) throw await this.disconnected;
      // Without the original error, because its data can name the account.
      if (this.config.authHelp && err instanceof RequestError && err.code === AUTH_REQUIRED) {
        throw new Error(this.config.authHelp);
      }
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
