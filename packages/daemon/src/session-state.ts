import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { McpServer } from '@agentclientprotocol/sdk';
import {
  AcpClient,
  type OpenedSession,
  type PermissionDecision,
  type PermissionRequest,
} from './acp-client.ts';
import type { HarnessRegistry } from './harnesses.ts';
import type { SessionStore } from './store.ts';
import type {
  Checkpoint,
  CheckpointDecision,
  CheckpointHistoryEntry,
  DaemonEvent,
  HarnessSpawnConfig,
  SessionDiff,
  SessionInfo,
  SessionStatus,
} from './types.ts';
import type { Worktree, WorktreeManager } from './worktree-manager.ts';

export type DaemonEventListener = (event: DaemonEvent) => void;

export interface CreateSessionInput {
  /** Id of a Harness in the registry. */
  harness: string;
  repoPath: string;
  name?: string;
  /** Start in the Harness's default mode instead of plan mode. */
  skipPlan?: boolean;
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

/** The Harness did not start, or did not open or load an ACP session. */
export class HarnessStartError extends Error {
  constructor(cause: unknown) {
    super(toError(cause).message, { cause });
    this.name = 'HarnessStartError';
  }
}

export interface SessionManagerOptions {
  /** How long a Harness can take to end an interrupted turn before it is killed. */
  cancelTimeoutMs?: number;
  /** How to start each Harness. The store never holds this, because it can hold secrets. */
  harnesses?: HarnessRegistry;
  /** The MCP servers that all Harnesses share. Called for every ACP session that opens or loads. */
  loadMcpServers?: () => { servers: McpServer[]; warnings: string[] };
}

const DECISIONS = {
  approve: 'approved',
  revise: 'revised',
  reject: 'rejected',
} as const satisfies Record<CheckpointResolution['decision'], CheckpointDecision>;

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
  /** Not started while the Session is `disconnected`. */
  client: AcpClient;
  /** The user sent a prompt, so the Harness has a conversation to load. */
  prompted: boolean;
  /** Set while the user closes the Session. Its Harness going away is then not an error. */
  closing: boolean;
  /** `initializing` because of resumeSession(), not createSession(). */
  resuming: boolean;
  /** Permission requests that wait for the user, oldest first. `info.checkpoint` is the first. */
  pending: PendingRequest[];
  /** Sent when the current turn ends: feedback on a Plan, or a text Interjection. */
  nextPrompt?: NextPrompt;
  /** Runs while `info.interrupting` is set. */
  cancelTimer?: NodeJS.Timeout;
  /** `session/prompt` is in flight. False at a `turnEnded` Checkpoint and during a mode change. */
  turnRunning?: boolean;
  /** The last Plan of this turn that did not block it. The user decides it when the turn ends. */
  proposedPlan?: string;
  /** This turn asked for feedback on a Plan, but never sent its text. */
  missingPlanContent?: boolean;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

const MISSING_PLAN =
  'The Harness asked for feedback on a Plan, but did not send its text. Ask it to show the full Plan.';

const unsupportedMcpServer = (name: string) =>
  `MCP server "${name}" is skipped: the Harness does not support its transport.`;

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
 * - A Plan that did not block its turn becomes a Checkpoint when the turn ends. Its approval leads
 *   to `idle`, because the Harness does not go on by itself.
 * - any -> `errored`
 * - `disconnected` (after a daemon restart) or `errored` -> `initializing` when the user resumes
 */
export class SessionManager {
  readonly harnesses: HarnessRegistry;
  private readonly worktreeManager: WorktreeManager;
  private readonly store: SessionStore;
  private readonly listeners = new Set<DaemonEventListener>();
  private readonly sessions = new Map<string, TrackedSession>();
  private readonly cancelTimeoutMs: number;
  private readonly loadMcpServers: NonNullable<SessionManagerOptions['loadMcpServers']>;
  private closed = false;

  /** Takes over `store`: brings back its Sessions as `disconnected`, and closes it in closeAll(). */
  constructor(worktreeManager: WorktreeManager, store: SessionStore, options: SessionManagerOptions = {}) {
    this.worktreeManager = worktreeManager;
    this.store = store;
    this.harnesses = options.harnesses ?? new Map();
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? 45_000;
    this.loadMcpServers = options.loadMcpServers ?? (() => ({ servers: [], warnings: [] }));

    store.recoverAfterRestart();
    for (const { info, prompted } of store.listSessions()) {
      this.sessions.set(info.id, {
        info,
        client: new AcpClient({ command: '' }),
        prompted,
        closing: false,
        resuming: false,
        pending: [],
      });
    }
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
    const spawn = this.getSpawnConfig(input.harness);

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
    const client = new AcpClient({ ...spawn, cwd: worktree.worktreePath });
    const session: TrackedSession = {
      info,
      client,
      prompted: false,
      closing: false,
      resuming: false,
      pending: [],
    };
    // Track before the next await so closeAll() can always reach the child process.
    this.sessions.set(id, session);
    this.listen(session);
    this.emit({ type: 'session:status', session: { ...info } });

    let warnings: string[];
    try {
      await client.start();
      const mcp = this.loadMcpServers();
      const { sessionId, modes, skippedMcpServers } = await client.newSession(worktree.worktreePath, mcp.servers);
      warnings = [...mcp.warnings, ...skippedMcpServers.map(unsupportedMcpServer)];
      info.acpSessionId = sessionId;
      // Now, and not at the first prompt, which the user would then have to write again.
      if (spawn.authHelp && (await client.checkAuthStatus()) === 'unauthenticated') {
        warnings.unshift(spawn.authHelp);
      }
      const targetMode = input.skipPlan ? 'default' : 'plan';
      if (!input.skipPlan && !modes?.availableModes.some((mode) => mode.id === 'plan')) {
        throw new Error('Harness has no plan mode. Skip the Plan to start this Session.');
      }
      // A Harness without modes has nothing to switch.
      if (modes && modes.currentModeId !== targetMode) await client.setMode(sessionId, targetMode);
      this.assertOpen();
      this.store.insertSession(session);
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
    this.warn(session, warnings);
    return { ...info };
  }

  /**
   * Start a new Harness for a `disconnected` or `errored` Session, in its worktree, and give it the
   * earlier conversation. A Session that has a Harness, or is already resuming, stays as it is.
   * On failure, the Session is `errored`, and the user can resume it again.
   */
  async resumeSession(sessionId: string): Promise<SessionInfo> {
    this.assertOpen();
    const session = this.requireSession(sessionId);
    const { info } = session;
    if (session.closing) throw new SessionStateError('be resumed', 'closing');
    if (info.status === 'initializing' && !session.resuming) {
      throw new SessionStateError('be resumed', info.status);
    }
    if (info.status !== 'disconnected' && info.status !== 'errored') return { ...info };

    let mcpWarnings: string[];
    session.resuming = true;
    // setStatus() alone never leaves `errored`.
    info.status = 'initializing';
    this.setStatus(session, 'initializing');
    try {
      if (!existsSync(info.worktreePath)) throw new Error(`Worktree is missing: ${info.worktreePath}`);
      const spawn = this.getSpawnConfig(info.harness);
      this.emit({ type: 'session:reset', sessionId });

      const previous = session.client;
      const client = new AcpClient({ ...spawn, cwd: info.worktreePath });
      // Replaced before the next await, so that closeAll() and runTurns() see the new client.
      session.client = client;
      this.listen(session);
      // Two Harnesses must not work in the same worktree.
      await previous.close();
      this.assertOpen();
      await client.start();

      const { planMode } = info;
      const { servers, warnings } = this.loadMcpServers();
      const { modes, skippedMcpServers } = await this.openAcpSession(session, servers);
      mcpWarnings = [...warnings, ...skippedMcpServers.map(unsupportedMcpServer)];
      const targetMode = planMode ? 'plan' : 'default';
      // Without a list of modes, still make sure that a Session in plan mode cannot write.
      if (modes ? modes.currentModeId !== targetMode : planMode) {
        await client.setMode(info.acpSessionId!, targetMode);
      }
      client.onClose((error) => this.fail(session, error ?? new Error('Harness closed')));
    } catch (err) {
      await session.client.close();
      this.fail(session, toError(err));
      throw new HarnessStartError(err);
    } finally {
      session.resuming = false;
    }
    this.setStatus(session, 'idle');
    this.warn(session, mcpWarnings);
    return { ...info };
  }

  /** Every Checkpoint of a Session and how the user decided it, oldest first. */
  getHistory(sessionId: string): CheckpointHistoryEntry[] {
    this.requireSession(sessionId);
    return this.store.getHistory(sessionId);
  }

  /** Start a prompt turn. Validates synchronously; the outcome arrives through events. */
  sendPrompt(sessionId: string, text: string): void {
    this.assertOpen();
    const session = this.requireSession(sessionId);
    const { info } = session;
    if (session.closing) throw new SessionStateError('take a prompt', 'closing');
    if (info.status !== 'idle' || !info.acpSessionId) {
      throw new SessionStateError('take a prompt', info.status);
    }
    if (!session.prompted) {
      // Before the prompt goes out: without this, a resume would drop the conversation.
      this.store.updateSession({ info, prompted: true });
      session.prompted = true;
    }

    this.setStatus(session, activeStatus(info));
    void this.runTurns(session, info.acpSessionId, text);
  }

  /**
   * Decide the Checkpoint a Session waits at: approve or revise a Plan, approve or reject a
   * permission request. Validates synchronously; the outcome arrives through events.
   */
  resolveCheckpoint(sessionId: string, resolution: CheckpointResolution): void {
    this.assertOpen();
    const session = this.requireSession(sessionId);
    const { info, pending } = session;
    if (session.closing) throw new SessionStateError('resolve a Checkpoint', 'closing');
    const [head] = pending;
    if (!head) throw new SessionStateError('resolve a Checkpoint', info.status);
    const { checkpoint } = head;
    const { id, kind } = checkpoint;
    if (id !== resolution.checkpointId) {
      throw new SessionStateError('resolve an outdated Checkpoint', info.status);
    }
    if (resolution.decision === (kind === 'plan' ? 'reject' : 'revise')) {
      throw new SessionStateError(`${resolution.decision} a ${kind} Checkpoint`, info.status);
    }

    // Before the Harness gets the answer: what it does next must have a decision on record.
    this.store.decideCheckpoint(id, DECISIONS[resolution.decision]);
    pending.shift();
    // After an ended turn, the Harness stays in plan mode until runTurns() switches it.
    if (checkpoint.kind === 'plan' && !checkpoint.turnEnded && resolution.decision === 'approve') {
      info.planMode = false;
    }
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
    if (['initializing', 'disconnected', 'errored'].includes(info.status) || !info.acpSessionId) {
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
    // Without a running turn, it could stop the next prompt instead. onClose reports a lost connection.
    if (session.turnRunning) client.cancel(info.acpSessionId).catch(() => {});
    this.expirePending(session, 'cancelled');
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
   * When the source repository is gone, git cannot do either, and the worktree stays on disk.
   */
  async closeSession(sessionId: string, { force = false }: { force?: boolean } = {}): Promise<void> {
    const session = this.requireSession(sessionId);
    const { info, client } = session;
    const assertClosable = () => {
      if (session.closing) throw new SessionStateError('be closed', 'closing');
      if (info.status === 'initializing') throw new SessionStateError('be closed', info.status);
    };

    assertClosable();
    const hasRepo = existsSync(info.repoPath);
    if (!force && hasRepo) {
      await this.worktreeManager.assertClean(info.worktreePath);
      // Another close request can get here first during the check.
      assertClosable();
    }

    session.closing = true;
    this.takeNextPrompt(session);
    try {
      await client.close();
      if (hasRepo) {
        await this.worktreeManager.removeWorktree({
          repoPath: info.repoPath,
          branch: info.branch,
          worktreePath: info.worktreePath,
          force,
        });
      }
      if (!this.closed) this.store.deleteSession(sessionId);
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

  /** Stop all Harness processes on daemon shutdown. Worktrees and saved Sessions stay on disk. */
  async closeAll(): Promise<void> {
    // Stops all writes to the store, also those of turns that end because their Harness stops.
    this.closed = true;
    await Promise.all([...this.sessions.values()].map(({ client }) => client.close()));
    this.store.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Daemon is shutting down');
  }

  /** Asks the Harness every time, because its settings can change while the daemon runs. */
  private getSpawnConfig(harnessId: string): HarnessSpawnConfig {
    try {
      const harness = this.harnesses.get(harnessId);
      if (!harness) throw new Error(`Reticle does not know the Harness "${harnessId}"`);
      return harness.spawn();
    } catch (err) {
      throw new HarnessStartError(err);
    }
  }

  private requireSession(sessionId: string): TrackedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new SessionNotFoundError(sessionId);
    return session;
  }

  /**
   * Write to the store, unless the daemon is shutting down. A failure only reaches the log: these
   * writes follow events that already happened, and recoverAfterRestart() repairs most of them.
   */
  private save(write: () => void): void {
    if (this.closed) return;
    try {
      write();
    } catch (err) {
      console.error('Could not save Session state:', err);
    }
  }

  /** Forward the events of the Session's current client. */
  private listen(session: TrackedSession): void {
    const { client, info } = session;
    client.onUpdate((text) => this.emit({ type: 'session:chunk', sessionId: info.id, text }));
    client.onModeChange((modeId) => this.setPlanMode(session, modeId === 'plan'));
    client.onPlan(({ plan }) => {
      if (plan !== undefined) session.proposedPlan = plan;
      session.missingPlanContent = session.proposedPlan === undefined;
    });
    client.onPermissionRequest((request, signal) => this.handlePermission(session, request, signal));
  }

  /** Load the ACP session of a Session that resumes, or open a new one if it has no conversation. */
  private async openAcpSession(
    { client, info, prompted }: TrackedSession,
    mcpServers: McpServer[],
  ): Promise<OpenedSession> {
    if (prompted) {
      if (!client.supportsLoadSession) throw new Error('Harness cannot load an earlier session');
      return client.loadSession(info.acpSessionId!, info.worktreePath, mcpServers);
    }
    // Claude's adapter saves a session at its first prompt, and cannot load one without.
    const { sessionId, ...opened } = await client.newSession(info.worktreePath, mcpServers);
    info.acpSessionId = sessionId;
    return opened;
  }

  /** Report problems that do not stop the Session, in one event: the UI shows only the last one. */
  private warn({ info }: TrackedSession, warnings: string[]): void {
    if (warnings.length === 0) return;
    this.emit({ type: 'session:error', sessionId: info.id, message: warnings.join(' ') });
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
          session.proposedPlan = undefined;
          session.missingPlanContent = false;
          session.turnRunning = true;
          await client.prompt(acpSessionId, next.text);
          session.turnRunning = false;
        }
        if (!info.interrupting && !session.nextPrompt) {
          if (session.proposedPlan !== undefined) {
            const decision = await this.holdPlan(session, session.proposedPlan);
            if (session.closing || session.client !== client || client.isClosed) return;
            // No prompt follows: only the user starts the work.
            if (decision === 'allow_once') await client.setMode(acpSessionId, 'default');
          } else if (session.missingPlanContent) {
            this.warn(session, [MISSING_PLAN]);
          }
        }
      } catch (err) {
        // A client reports its end late. By then, the user can have resumed with another one.
        if (session.closing || session.client !== client) return;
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

  /** Wait for the decision on a Plan whose turn has ended. The Harness itself waits for nothing. */
  private holdPlan(session: TrackedSession, plan: string): Promise<PermissionDecision> {
    // Requests that the ended turn left behind would come before the Plan.
    this.expirePending(session, 'reject_once');
    const checkpoint: Checkpoint = { id: randomUUID(), kind: 'plan', plan, turnEnded: true };
    this.store.insertCheckpoint(session.info.id, checkpoint);
    return new Promise((decide) => {
      session.pending.push({ checkpoint, decide });
      this.showNextCheckpoint(session);
    });
  }

  /** End the turn and its interrupt, if there is one, and take the queued prompt. */
  private takeNextPrompt(session: TrackedSession): NextPrompt | undefined {
    const { nextPrompt } = session;
    clearTimeout(session.cancelTimer);
    delete session.info.interrupting;
    session.turnRunning = false;
    session.nextPrompt = undefined;
    return nextPrompt;
  }

  /** Hold a request until the user decides. Reject one that the user cannot decide. */
  private handlePermission(
    session: TrackedSession,
    { title, plan, toolKind, rawInput, locations, canApprove }: PermissionRequest,
    signal: AbortSignal,
  ): PermissionDecision | Promise<PermissionDecision> {
    const { info, closing, pending, nextPrompt, turnRunning } = session;
    if (info.interrupting || this.closed) return 'cancelled';
    // With feedback still to deliver, another Plan is already outdated.
    if (closing || (plan !== undefined && nextPrompt)) return 'reject_once';
    if (!canApprove || !turnRunning) {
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
    this.store.insertCheckpoint(info.id, checkpoint);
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
    this.save(() => this.store.decideCheckpoint(request.checkpoint.id, 'expired'));
    if (index === 0) this.showNextCheckpoint(session);
  }

  /** Answer the requests that the user did not decide in time. They are never on record as rejected. */
  private expirePending({ pending }: TrackedSession, answer: PermissionDecision): void {
    for (const { checkpoint, decide } of pending.splice(0)) {
      this.save(() => this.store.decideCheckpoint(checkpoint.id, 'expired'));
      decide(answer);
    }
  }

  /** Wait at the oldest pending request, or go back to work when none is left. */
  private showNextCheckpoint(session: TrackedSession): void {
    const { info, pending } = session;
    if (pending.length === 0) return this.setStatus(session, activeStatus(info));
    info.checkpoint = pending[0].checkpoint;
    this.setStatus(session, 'waiting');
  }

  private setPlanMode(session: TrackedSession, planMode: boolean): void {
    const { info, closing } = session;
    if (closing || info.planMode === planMode) return;
    info.planMode = planMode;
    this.save(() => this.store.updateSession(session));
    this.emit({ type: 'session:status', session: { ...info } });
  }

  private setStatus(session: TrackedSession, status: SessionStatus): void {
    const { info } = session;
    if (session.closing || info.status === 'errored') return;
    if (status !== 'waiting') {
      delete info.checkpoint;
      // Requests are left only when the turn ended or the Harness died before the user decided.
      this.expirePending(session, 'reject_once');
    }
    info.status = status;
    this.save(() => this.store.updateSession(session));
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
