export type SessionStatus =
  | 'initializing'
  | 'planning'
  | 'running'
  | 'waiting'
  | 'idle'
  /** The daemon restarted. The Session has no Harness until the user resumes it. */
  | 'disconnected'
  | 'errored';

export type Checkpoint =
  | { id: string; kind: 'plan'; plan: string }
  | {
      id: string;
      kind: 'permission';
      title: string;
      toolKind?: string;
      /** The tool's arguments, exactly as the Harness sent them. */
      rawInput?: unknown;
      /** Paths the tool touches. */
      locations?: string[];
    };

/** `expired`: the request went away before the user decided it. */
export type CheckpointDecision = 'approved' | 'revised' | 'rejected' | 'expired';

/** A past Checkpoint. A `rawInput` above 64 KB is `{ truncated: true, originalBytes }` instead. */
export type CheckpointHistoryEntry = Checkpoint & {
  /** Unset while the Checkpoint waits for the user. */
  decision?: CheckpointDecision;
  createdAt: string;
  decidedAt?: string;
};

export interface SessionHistory {
  /** Oldest first. */
  checkpoints: CheckpointHistoryEntry[];
}

export interface SessionInfo {
  id: string;
  name: string;
  harness: string;
  repoPath: string;
  branch: string;
  worktreePath: string;
  /** The commit the worktree started from. The Session's diff is relative to it. */
  baseCommit: string;
  status: SessionStatus;
  /** The Harness is in plan mode: it proposes a Plan before it changes files. */
  planMode: boolean;
  /** What the user must decide. Set only while `status` is `waiting`. */
  checkpoint?: Checkpoint;
  /** The user stopped the turn, and the Harness has not ended it yet. */
  interrupting?: boolean;
  acpSessionId?: string;
  createdAt: string;
}

export interface DiffHunk {
  /** The whole `@@ ... @@` line. */
  header: string;
  oldStart: number;
  newStart: number;
  /** Each line keeps its `+`, `-` or space prefix. `\ No newline at end of file` is a line too. */
  lines: string[];
}

export interface DiffFile {
  path: string;
  /** Not known for an omitted file, which is always `modified`. */
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
  /** Also set for a file above git's `core.bigFileThreshold`. */
  binary: boolean;
  /** The diff was too large to include this file's hunks. */
  omitted?: boolean;
  hunks: DiffHunk[];
}

export interface DiffConflict {
  path: string;
  /** The other Sessions that changed this path. */
  sessions: Array<{ id: string; name: string }>;
}

export interface SessionDiff {
  baseCommit: string;
  files: DiffFile[];
  /** Changed paths whose contents are never sent: `.env*` files and nested repositories. */
  withheld: string[];
  /** Paths whose staged version is not what is on disk. `files` shows what is on disk. */
  stagedDiffers: string[];
  conflicts: DiffConflict[];
  /** Names of Sessions that could not be checked for conflicts. */
  unchecked: string[];
}

export type DaemonEvent =
  | { type: 'session:status'; session: SessionInfo }
  /** A new Harness takes over. It can replay the output from the start, so drop what is there. */
  | { type: 'session:reset'; sessionId: string }
  | { type: 'session:chunk'; sessionId: string; text: string }
  | { type: 'session:error'; sessionId: string; message: string }
  | { type: 'session:closed'; sessionId: string };

export type CheckpointResolution = { checkpointId: string } & (
  | { decision: 'approve' | 'reject' }
  | { decision: 'revise'; feedback: string }
);

export interface DaemonClient {
  listSessions(): Promise<SessionInfo[]>;
  createSession(input: { repoPath?: string; name?: string; skipPlan?: boolean }): Promise<SessionInfo>;
  /** Rejects with status 409 when closing would lose work and `force` is not set. */
  closeSession(sessionId: string, options?: { force?: boolean }): Promise<void>;
  sendPrompt(sessionId: string, text: string): Promise<void>;
  resolveCheckpoint(sessionId: string, body: CheckpointResolution): Promise<void>;
  /** Stop the current turn. With `text`, send it as the next prompt; without it, go idle. */
  interject(sessionId: string, text?: string): Promise<void>;
  /** What the Session changed since it started. */
  getSessionDiff(sessionId: string): Promise<SessionDiff>;
  /** Start a new Harness for a `disconnected` or `errored` Session. Resolves when it is ready. */
  resumeSession(sessionId: string): Promise<SessionInfo>;
  getSessionHistory(sessionId: string): Promise<SessionHistory>;
  /** Connects again when the connection is lost. The daemon then sends the status of each Session. */
  subscribe(listener: (event: DaemonEvent) => void): () => void;
}

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 10_000;

/** A non-OK response from the daemon. */
export class DaemonRequestError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'DaemonRequestError';
    this.status = status;
  }
}

/** The daemon's `{ error }` message, or `fallback (status)` when the body has none. */
async function responseError(res: Response, fallback: string): Promise<DaemonRequestError> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const message = body?.error;
  return new DaemonRequestError(
    typeof message === 'string' && message ? message : `${fallback} (${res.status})`,
    res.status,
  );
}

export function createBrowserDaemonClient(baseUrl = ''): DaemonClient {
  return {
    async listSessions() {
      const res = await fetch(`${baseUrl}/api/sessions`);
      if (!res.ok) throw await responseError(res, 'Failed to list sessions');
      const data = (await res.json()) as { sessions: SessionInfo[] };
      return data.sessions;
    },
    async createSession(input) {
      const res = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw await responseError(res, 'Failed to create session');
      const data = (await res.json()) as { session: SessionInfo };
      return data.session;
    },
    async closeSession(sessionId, { force = false } = {}) {
      const query = force ? '?force=true' : '';
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}${query}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw await responseError(res, 'Failed to close session');
    },
    async sendPrompt(sessionId, text) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) throw await responseError(res, 'Failed to send prompt');
    },
    async resolveCheckpoint(sessionId, body) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/checkpoint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw await responseError(res, 'Failed to resolve the Checkpoint');
    },
    async interject(sessionId, text) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/interject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) throw await responseError(res, 'Failed to interject');
    },
    async getSessionDiff(sessionId) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/diff`);
      if (!res.ok) throw await responseError(res, 'Failed to load changes');
      return (await res.json()) as SessionDiff;
    },
    async resumeSession(sessionId) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/resume`, {
        method: 'POST',
      });
      if (!res.ok) throw await responseError(res, 'Failed to resume session');
      const data = (await res.json()) as { session: SessionInfo };
      return data.session;
    },
    async getSessionHistory(sessionId) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/history`);
      if (!res.ok) throw await responseError(res, 'Failed to load history');
      return (await res.json()) as SessionHistory;
    },
    subscribe(listener) {
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = baseUrl
        ? `${baseUrl.replace(/^http/, 'ws')}/ws`
        : `${wsProto}//${window.location.host}/ws`;
      let socket: WebSocket;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let delay = RECONNECT_MIN_MS;
      let stopped = false;
      const connect = () => {
        socket = new WebSocket(wsUrl);
        socket.addEventListener('open', () => {
          delay = RECONNECT_MIN_MS;
        });
        socket.addEventListener('message', (ev) => {
          listener(JSON.parse(String(ev.data)) as DaemonEvent);
        });
        // Also fires when the connection attempt fails.
        socket.addEventListener('close', () => {
          if (stopped) return;
          timer = setTimeout(connect, delay);
          delay = Math.min(delay * 2, RECONNECT_MAX_MS);
        });
      };
      connect();
      return () => {
        stopped = true;
        clearTimeout(timer);
        socket.close();
      };
    },
  };
}
