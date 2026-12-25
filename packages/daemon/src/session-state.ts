import { randomUUID } from 'node:crypto';
import { AcpClient } from './acp-client.ts';
import type { DaemonEvent, HarnessSpawnConfig, SessionInfo, SessionStatus } from './types.ts';
import type { Worktree, WorktreeManager } from './worktree-manager.ts';

export type DaemonEventListener = (event: DaemonEvent) => void;

export interface CreateSessionInput {
  harness: string;
  repoPath: string;
  name?: string;
  spawn: HarnessSpawnConfig;
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionStateError extends Error {
  constructor(action: string, status: SessionStatus | 'closing') {
    super(`Session cannot ${action} while ${status}`);
    this.name = 'SessionStateError';
  }
}

/** The Harness did not start, or did not open an ACP session. */
export class HarnessStartError extends Error {
  constructor(cause: unknown) {
    super(toError(cause).message, { cause });
    this.name = 'HarnessStartError';
  }
}

interface TrackedSession {
  info: SessionInfo;
  client: AcpClient;
  /** Set while the user closes the Session. Its Harness going away is then not an error. */
  closing: boolean;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Session lifecycle state machine.
 *
 * Owns `SessionInfo` records, their `AcpClient` instances and their git worktrees,
 * transitions status (`initializing` -> `idle` <-> `running`, any -> `errored`, which is terminal),
 * and emits `DaemonEvent` updates to WebSocket subscribers.
 */
export class SessionManager {
  private readonly worktreeManager: WorktreeManager;
  private readonly listeners = new Set<DaemonEventListener>();
  private readonly sessions = new Map<string, TrackedSession>();
  private closed = false;

  constructor(worktreeManager: WorktreeManager) {
    this.worktreeManager = worktreeManager;
  }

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

  /**
   * Create a worktree, start a Harness in it, call `session/new`, and return `SessionInfo`.
   * Leaves no Session, process or worktree behind on failure.
   */
  async createSession(input: CreateSessionInput): Promise<SessionInfo> {
    this.assertOpen();

    const id = randomUUID();
    const worktree = await this.worktreeManager.createWorktree({
      sessionId: id,
      repoPath: input.repoPath,
      name: input.name,
    });
    try {
      // closeAll() can run during the await above, and it cannot see this Session yet.
      this.assertOpen();
    } catch (err) {
      await this.discardWorktree(worktree);
      throw err;
    }

    const info: SessionInfo = {
      id,
      name: input.name?.trim() || `Session ${id.slice(0, 8)}`,
      harness: input.harness,
      ...worktree,
      status: 'initializing',
      createdAt: new Date().toISOString(),
    };
    const client = new AcpClient({ ...input.spawn, cwd: worktree.worktreePath });
    const session: TrackedSession = { info, client, closing: false };
    // Track before the next await so closeAll() can always reach the child process.
    this.sessions.set(id, session);
    client.onUpdate((text) => this.emit({ type: 'session:chunk', sessionId: id, text }));
    this.emit({ type: 'session:status', session: { ...info } });

    try {
      await client.start();
      info.acpSessionId = await client.newSession(worktree.worktreePath);
    } catch (err) {
      await client.close();
      this.sessions.delete(id);
      await this.discardWorktree(worktree);
      this.emit({ type: 'session:closed', sessionId: id });
      throw new HarnessStartError(err);
    }
    // Registered only now: a Harness that dies during startup rejects the calls above instead.
    client.onClose((error) => this.fail(session, error ?? new Error('Harness closed')));
    this.setStatus(session, 'idle');
    return { ...info };
  }

  /** Start a prompt turn. Validates synchronously; the outcome arrives through events. */
  sendPrompt(sessionId: string, text: string): void {
    const session = this.requireSession(sessionId);
    const { info, client } = session;
    if (session.closing) throw new SessionStateError('take a prompt', 'closing');
    if (info.status !== 'idle' || !info.acpSessionId) {
      throw new SessionStateError('take a prompt', info.status);
    }

    this.setStatus(session, 'running');
    client
      .prompt(info.acpSessionId, text)
      .then(() => this.setStatus(session, 'idle'))
      .catch((err: unknown) => {
        if (session.closing) return;
        const error = toError(err);
        if (client.isClosed) {
          this.fail(session, error);
          return;
        }
        this.emit({ type: 'session:error', sessionId, message: error.message });
        this.setStatus(session, 'idle');
      });
  }

  /**
   * Stop the Harness, then remove the Session and its worktree.
   * Without `force`, a worktree with work to lose rejects and leaves the Session running.
   */
  async closeSession(sessionId: string, { force = false }: { force?: boolean } = {}): Promise<void> {
    const session = this.requireSession(sessionId);
    const { info, client } = session;
    const assertClosable = () => {
      if (session.closing) throw new SessionStateError('be closed', 'closing');
      if (info.status === 'initializing') throw new SessionStateError('be closed', info.status);
    };

    assertClosable();
    if (!force) {
      await this.worktreeManager.assertClean(info.worktreePath);
      // Another close request can get here first during the check.
      assertClosable();
    }

    session.closing = true;
    try {
      await client.close();
      await this.worktreeManager.removeWorktree({
        repoPath: info.repoPath,
        branch: info.branch,
        worktreePath: info.worktreePath,
        force,
      });
    } catch (err) {
      // The worktree is still there, for example because the Harness wrote a file after the check.
      // Keep the Session, now without a Harness, so the user can close it again.
      session.closing = false;
      this.setStatus(session, 'errored');
      throw err;
    }
    this.sessions.delete(sessionId);
    this.emit({ type: 'session:closed', sessionId });
  }

  /** Stop all Harness processes on daemon shutdown. Worktrees stay on disk. */
  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.sessions.values()].map(({ client }) => client.close()));
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Daemon is shutting down');
  }

  private requireSession(sessionId: string): TrackedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    return session;
  }

  /** Best-effort removal of a worktree that no Session ever used. */
  private async discardWorktree(worktree: Worktree): Promise<void> {
    try {
      await this.worktreeManager.removeWorktree({ ...worktree, force: true });
    } catch (err) {
      console.error(`Could not remove worktree ${worktree.worktreePath}:`, err);
    }
  }

  private setStatus({ info, closing }: TrackedSession, status: SessionStatus): void {
    if (closing || info.status === 'errored') return;
    info.status = status;
    this.emit({ type: 'session:status', session: { ...info } });
  }

  private fail(session: TrackedSession, error: Error): void {
    const { info, client, closing } = session;
    if (closing || info.status === 'errored') return;
    this.setStatus(session, 'errored');
    this.emit({ type: 'session:error', sessionId: info.id, message: error.message });
    // The Harness can drop its connection and keep running; never leave it behind.
    void client.close();
  }
}
