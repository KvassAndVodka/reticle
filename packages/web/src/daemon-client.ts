export type SessionStatus = 'initializing' | 'planning' | 'running' | 'waiting' | 'idle' | 'errored';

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

export interface SessionInfo {
  id: string;
  name: string;
  harness: string;
  repoPath: string;
  branch: string;
  worktreePath: string;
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

export type DaemonEvent =
  | { type: 'session:status'; session: SessionInfo }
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
  subscribe(listener: (event: DaemonEvent) => void): () => void;
}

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
    subscribe(listener) {
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = baseUrl
        ? `${baseUrl.replace(/^http/, 'ws')}/ws`
        : `${wsProto}//${window.location.host}/ws`;
      const socket = new WebSocket(wsUrl);
      socket.addEventListener('message', (ev) => {
        listener(JSON.parse(String(ev.data)) as DaemonEvent);
      });
      return () => socket.close();
    },
  };
}
