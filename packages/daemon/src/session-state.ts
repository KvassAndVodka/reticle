import { randomUUID } from 'node:crypto';
import { AcpClient, type PermissionDecision, type PermissionRequest } from './acp-client.ts';
import type {
  Checkpoint,
  DaemonEvent,
  HarnessSpawnConfig,
  SessionDiff,
  SessionInfo,
  SessionStatus,
} from './types.ts';
import type { Worktree, WorktreeManager } from './worktree-manager.ts';

export type DaemonEventListener = (event: DaemonEvent) => void;

export interface CreateSessionInput {
  harness: string;
  repoPath: string;
  name?: string;
  /** Start in the Harness's default mode instead of plan mode. */
  skipPlan?: boolean;
  spawn: HarnessSpawnConfig;
}

export type CheckpointResolution = { checkpointId: string } & (
  | { decision: 'approve' | 'reject' }
  | { decision: 'revise'; feedback: string }
);

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionStateError extends Error {
  constructor(action: string, status: SessionStatus | 'closing' | 'interrupting') {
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

export interface SessionManagerOptions {
  /** How long a Harness can take to end an interrupted turn before it is killed. */
  cancelTimeoutMs?: number;
}

interface PendingRequest {
  checkpoint: Checkpoint;
  decide: (decision: PermissionDecision) => void;
}

interface NextPrompt {
  text: string;
  /** Feedback on a Plan: enter plan mode first, also when the Plan arrived outside it. */
  revisesPlan: boolean;
}

interface TrackedSession {
  info: SessionInfo;
  client: AcpClient;
  /** Set while the user closes the Session. Its Harness going away is then not an error. */
  closing: boolean;
  /** Permission requests that wait for the user, oldest first. `info.checkpoint` is the first. */
  pending: PendingRequest[];
  /** Sent when the current turn ends: feedback on a Plan, or a text Interjection. */
  nextPrompt?: NextPrompt;
  /** Runs while `info.interrupting` is set. */
  cancelTimer?: NodeJS.Timeout;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** The status of a Session whose Harness works on a turn. */
function activeStatus({ planMode }: SessionInfo): SessionStatus {
  return planMode ? 'planning' : 'running';
}

/**
 * Session lifecycle state machine.
 *
 * Owns `SessionInfo` records, their `AcpClient` instances and their git worktrees,
 * transitions status, and emits `DaemonEvent` updates to WebSocket subscribers:
 *
 * - `initializing` -> `idle`
 * - `idle` -> `planning` (in plan mode) or `running`, and back when the turn ends
 * - `planning` or `running` -> `waiting` when a Plan or a permission request arrives
 * - `waiting` -> `planning` or `running` when no request is left to decide, or on an interrupt
 * - any -> `errored`, which is terminal
 */
export class SessionManager {
  private readonly worktreeManager: WorktreeManager;
  private readonly listeners = new Set<DaemonEventListener>();
  private readonly sessions = new Map<string, TrackedSession>();
  private readonly cancelTimeoutMs: number;
  private closed = false;

  constructor(worktreeManager: WorktreeManager, options: SessionManagerOptions = {}) {
    this.worktreeManager = worktreeManager;
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? 45_000;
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
      planMode: !input.skipPlan,
      createdAt: new Date().toISOString(),
    };
    const client = new AcpClient({ ...input.spawn, cwd: worktree.worktreePath });
    const session: TrackedSession = { info, client, closing: false, pending: [] };
    // Track before the next await so closeAll() can always reach the child process.
    this.sessions.set(id, session);
    client.onUpdate((text) => this.emit({ type: 'session:chunk', sessionId: id, text }));
    client.onModeChange((modeId) => this.setPlanMode(session, modeId === 'plan'));
    client.onPermissionRequest((request, signal) => this.handlePermission(session, request, signal));
    this.emit({ type: 'session:status', session: { ...info } });

    try {
      await client.start();
      const { sessionId, modes } = await client.newSession(worktree.worktreePath);
      info.acpSessionId = sessionId;
      const targetMode = input.skipPlan ? 'default' : 'plan';
      if (!input.skipPlan && !modes?.availableModes.some((mode) => mode.id === 'plan')) {
        throw new Error('Harness has no plan mode. Skip the Plan to start this Session.');
      }
      // A Harness without modes has nothing to switch.
      if (modes && modes.currentModeId !== targetMode) await client.setMode(sessionId, targetMode);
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
    const { info } = session;
    if (session.closing) throw new SessionStateError('take a prompt', 'closing');
    if (info.status !== 'idle' || !info.acpSessionId) {
      throw new SessionStateError('take a prompt', info.status);
    }

    this.setStatus(session, activeStatus(info));
    void this.runTurns(session, info.acpSessionId, text);
  }

  /**
   * Decide the Checkpoint a Session waits at: approve or revise a Plan, approve or reject a
   * permission request. Validates synchronously; the outcome arrives through events.
   */
  resolveCheckpoint(sessionId: string, resolution: CheckpointResolution): void {
    const session = this.requireSession(sessionId);
    const { info, pending } = session;
    if (session.closing) throw new SessionStateError('resolve a Checkpoint', 'closing');
    const [head] = pending;
    if (!head) throw new SessionStateError('resolve a Checkpoint', info.status);
    const { id, kind } = head.checkpoint;
    if (id !== resolution.checkpointId) {
      throw new SessionStateError('resolve an outdated Checkpoint', info.status);
    }
    if (resolution.decision === (kind === 'plan' ? 'reject' : 'revise')) {
      throw new SessionStateError(`${resolution.decision} a ${kind} Checkpoint`, info.status);
    }

    pending.shift();
    if (kind === 'plan' && resolution.decision === 'approve') info.planMode = false;
    if (resolution.decision === 'revise') {
      session.nextPrompt = { text: resolution.feedback, revisesPlan: true };
    }
    this.showNextCheckpoint(session);
    head.decide(resolution.decision === 'approve' ? 'allow_once' : 'reject_once');
  }

  /**
   * Stop the current turn, then send `text` as the next prompt, or go `idle` without it.
   * An idle Session takes `text` as a normal prompt.
   * Validates synchronously; the outcome arrives through events.
   */
  interject(sessionId: string, text?: string): void {
    const session = this.requireSession(sessionId);
    const { info, client } = session;
    if (session.closing) throw new SessionStateError('take an Interjection', 'closing');
    if (info.status === 'initializing' || info.status === 'errored' || !info.acpSessionId) {
      throw new SessionStateError('take an Interjection', info.status);
    }
    if (info.status === 'idle') {
      if (text !== undefined) this.sendPrompt(sessionId, text);
      return;
    }
    if (info.interrupting && text !== undefined && session.nextPrompt) {
      throw new SessionStateError('take another Interjection', 'interrupting');
    }

    // Replaces feedback that is still queued, but the Plan it was about stays unapproved.
    const revisesPlan = session.nextPrompt?.revisesPlan ?? false;
    session.nextPrompt = text === undefined ? undefined : { text, revisesPlan };
    if (info.interrupting) return;

    info.interrupting = true;
    session.cancelTimer = setTimeout(
      () => this.fail(session, new Error(`Harness did not stop within ${this.cancelTimeoutMs}ms`)),
      this.cancelTimeoutMs,
    );
    // Before the answers below, so that the Harness does not go on when it gets them.
    // onClose reports a lost connection.
    client.cancel(info.acpSessionId).catch(() => {});
    for (const { decide } of session.pending.splice(0)) decide('cancelled');
    this.setStatus(session, activeStatus(info));
  }

  /**
   * What a Session changed since it started, and which of those paths other open Sessions of the
   * same repository changed too.
   */
  async getSessionDiff(sessionId: string): Promise<SessionDiff> {
    const { info, closing } = this.requireSession(sessionId);
    if (closing) throw new SessionStateError('show its changes', 'closing');
    if (info.status === 'initializing') throw new SessionStateError('show its changes', info.status);

    const others = [...this.sessions.values()].filter(
      (other) =>
        other.info.id !== sessionId &&
        other.info.repoPath === info.repoPath &&
        other.info.status !== 'initializing' &&
        !other.closing,
    );
    const unchecked: string[] = [];
    const [diff, ...changes] = await Promise.all([
      this.worktreeManager.getWorktreeDiff(info.worktreePath, info.baseCommit),
      ...others.map(async ({ info: { id, name, worktreePath, baseCommit } }) => {
        try {
          return { id, name, paths: await this.worktreeManager.getChangedPaths(worktreePath, baseCommit) };
        } catch {
          unchecked.push(name);
          return { id, name, paths: new Set<string>() };
        }
      }),
    ]);

    const conflicts = [...diff.files.map(({ path }) => path), ...diff.withheld]
      .map((path) => ({
        path,
        sessions: changes.filter(({ paths }) => paths.has(path)).map(({ id, name }) => ({ id, name })),
      }))
      .filter(({ sessions }) => sessions.length > 0);
    return { ...diff, conflicts, unchecked };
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
    this.takeNextPrompt(session);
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

  /** Run a prompt turn, then one more for each queued prompt, then go `idle`. */
  private async runTurns(session: TrackedSession, acpSessionId: string, prompt: string): Promise<void> {
    const { info, client } = session;
    let next: NextPrompt | undefined = { text: prompt, revisesPlan: false };
    while (next) {
      try {
        if (next.revisesPlan && !info.planMode) await client.setMode(acpSessionId, 'plan');
        // An interrupt during the mode change stops this prompt too.
        if (!info.interrupting) {
          if (info.status !== activeStatus(info)) this.setStatus(session, activeStatus(info));
          await client.prompt(acpSessionId, next.text);
        }
      } catch (err) {
        if (session.closing) return;
        const error = toError(err);
        if (client.isClosed) {
          this.fail(session, error);
          return;
        }
        this.emit({ type: 'session:error', sessionId: info.id, message: error.message });
      }
      const wasInterrupting = info.interrupting;
      next = this.takeNextPrompt(session);
      if (next && wasInterrupting) this.setStatus(session, activeStatus(info));
    }
    this.setStatus(session, 'idle');
  }

  /** End the interrupt, if there is one, and take the queued prompt. */
  private takeNextPrompt(session: TrackedSession): NextPrompt | undefined {
    const { nextPrompt } = session;
    clearTimeout(session.cancelTimer);
    delete session.info.interrupting;
    session.nextPrompt = undefined;
    return nextPrompt;
  }

  /** Hold a request until the user decides. Reject one that the user cannot decide. */
  private handlePermission(
    session: TrackedSession,
    { title, plan, toolKind, rawInput, locations, canApprove }: PermissionRequest,
    signal: AbortSignal,
  ): PermissionDecision | Promise<PermissionDecision> {
    const { info, closing, pending, nextPrompt } = session;
    if (info.interrupting) return 'cancelled';
    // With feedback still to deliver, another Plan is already outdated.
    if (closing || (plan !== undefined && nextPrompt)) return 'reject_once';
    if (!canApprove || !['planning', 'running', 'waiting'].includes(info.status)) {
      const reason = canApprove ? 'outside a turn' : 'that cannot be approved once';
      this.emit({
        type: 'session:error',
        sessionId: info.id,
        message: `Reticle rejected a permission request ${reason}: ${title}`,
      });
      return 'reject_once';
    }
    const id = randomUUID();
    const checkpoint: Checkpoint =
      plan === undefined
        ? { id, kind: 'permission', title, toolKind, rawInput, locations }
        : { id, kind: 'plan', plan };
    return new Promise((decide) => {
      const request = { checkpoint, decide };
      pending.push(request);
      signal.addEventListener('abort', () => this.withdraw(session, request), { once: true });
      if (pending.length === 1) this.showNextCheckpoint(session);
    });
  }

  /** Drop a request that the Harness no longer waits for. */
  private withdraw(session: TrackedSession, request: PendingRequest): void {
    const index = session.pending.indexOf(request);
    // A lost connection aborts requests too; fail() then clears all of them.
    if (index === -1 || session.client.isClosed) return;
    session.pending.splice(index, 1);
    if (index === 0) this.showNextCheckpoint(session);
  }

  /** Wait at the oldest pending request, or go back to work when none is left. */
  private showNextCheckpoint(session: TrackedSession): void {
    const { info, pending } = session;
    if (pending.length === 0) return this.setStatus(session, activeStatus(info));
    info.checkpoint = pending[0].checkpoint;
    this.setStatus(session, 'waiting');
  }

  private setPlanMode({ info, closing }: TrackedSession, planMode: boolean): void {
    if (closing || info.planMode === planMode) return;
    info.planMode = planMode;
    this.emit({ type: 'session:status', session: { ...info } });
  }

  private setStatus(session: TrackedSession, status: SessionStatus): void {
    const { info } = session;
    if (session.closing || info.status === 'errored') return;
    if (status !== 'waiting') {
      delete info.checkpoint;
      // Requests are left only when the turn ended or the Harness died before the user decided.
      for (const { decide } of session.pending.splice(0)) decide('reject_once');
    }
    info.status = status;
    this.emit({ type: 'session:status', session: { ...info } });
  }

  private fail(session: TrackedSession, error: Error): void {
    const { info, client, closing } = session;
    if (closing || info.status === 'errored') return;
    this.takeNextPrompt(session);
    this.setStatus(session, 'errored');
    this.emit({ type: 'session:error', sessionId: info.id, message: error.message });
    // The Harness can drop its connection and keep running; never leave it behind.
    void client.close();
  }
}
