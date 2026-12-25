import { randomUUID } from 'node:crypto';
import { AcpClient } from './acp-client.ts';
import type { DaemonEvent, HarnessSpawnConfig, SessionInfo, SessionStatus } from './types.ts';

export type DaemonEventListener = (event: DaemonEvent) => void;

export interface CreateSessionInput {
  harness: string;
  cwd: string;
  spawn: HarnessSpawnConfig;
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionStateError extends Error {
  constructor(status: SessionStatus) {
    super(`Session cannot take a prompt while ${status}`);
    this.name = 'SessionStateError';
  }
}

interface TrackedSession {
  info: SessionInfo;
  client: AcpClient;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Session lifecycle state machine.
 *
 * Owns `SessionInfo` records and their `AcpClient` instances,
 * transitions status (`initializing` -> `idle` <-> `running`, any -> `errored`, which is terminal),
 * and emits `DaemonEvent` updates to WebSocket subscribers.
 */
export class SessionManager {
  private readonly listeners = new Set<DaemonEventListener>();
  private readonly sessions = new Map<string, TrackedSession>();
  private closed = false;

  onEvent(listener: DaemonEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  protected emit(event: DaemonEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /** Copies of all Sessions, oldest first. */
  listSessions(): SessionInfo[] {
    return [...this.sessions.values()].map(({ info }) => ({ ...info }));
  }

  /** Create a Session, start its AcpClient, call `session/new`, and return `SessionInfo`. */
  async createSession(input: CreateSessionInput): Promise<SessionInfo> {
    if (this.closed) throw new Error('Daemon is shutting down');

    const info: SessionInfo = {
      id: randomUUID(),
      harness: input.harness,
      cwd: input.cwd,
      status: 'initializing',
      createdAt: new Date().toISOString(),
    };
    const client = new AcpClient(input.spawn);
    const session: TrackedSession = { info, client };
    // Track before the first await so closeAll() can always reach the child process.
    this.sessions.set(info.id, session);
    client.onUpdate((text) => this.emit({ type: 'session:chunk', sessionId: info.id, text }));
    client.onClose((error) => this.fail(session, error ?? new Error('Harness closed')));
    this.emit({ type: 'session:status', session: { ...info } });

    try {
      await client.start();
      info.acpSessionId = await client.newSession(input.cwd);
    } catch (err) {
      const error = toError(err);
      this.fail(session, error);
      await client.close();
      throw error;
    }
    this.setStatus(info, 'idle');
    return { ...info };
  }

  /** Start a prompt turn. Validates synchronously; the outcome arrives through events. */
  sendPrompt(sessionId: string, text: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    const { info, client } = session;
    if (info.status !== 'idle' || !info.acpSessionId) throw new SessionStateError(info.status);

    this.setStatus(info, 'running');
    client
      .prompt(info.acpSessionId, text)
      .then(() => this.setStatus(info, 'idle'))
      .catch((err: unknown) => {
        const error = toError(err);
        if (client.isClosed) {
          this.fail(session, error);
          return;
        }
        this.emit({ type: 'session:error', sessionId, message: error.message });
        this.setStatus(info, 'idle');
      });
  }

  /** Close all Sessions and child processes on daemon shutdown. */
  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.sessions.values()].map(({ client }) => client.close()));
  }

  private setStatus(info: SessionInfo, status: SessionStatus): void {
    if (info.status === 'errored') return;
    info.status = status;
    this.emit({ type: 'session:status', session: { ...info } });
  }

  private fail({ info, client }: TrackedSession, error: Error): void {
    if (info.status === 'errored') return;
    this.setStatus(info, 'errored');
    this.emit({ type: 'session:error', sessionId: info.id, message: error.message });
    // The Harness can drop its connection and keep running; never leave it behind.
    void client.close();
  }
}
