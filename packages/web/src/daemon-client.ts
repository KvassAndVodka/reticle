export type SessionStatus = 'initializing' | 'idle' | 'running' | 'errored';

export interface SessionInfo {
  id: string;
  harness: string;
  cwd: string;
  status: SessionStatus;
  acpSessionId?: string;
  createdAt: string;
}

export type DaemonEvent =
  | { type: 'session:status'; session: SessionInfo }
  | { type: 'session:chunk'; sessionId: string; text: string }
  | { type: 'session:error'; sessionId: string; message: string };

export interface DaemonClient {
  listSessions(): Promise<SessionInfo[]>;
  createSession(input: { cwd?: string }): Promise<SessionInfo>;
  sendPrompt(sessionId: string, text: string): Promise<void>;
  subscribe(listener: (event: DaemonEvent) => void): () => void;
}

/** The daemon's `{ error }` message, or `fallback (status)` when the body has none. */
async function responseError(res: Response, fallback: string): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const message = body?.error;
  return new Error(typeof message === 'string' && message ? message : `${fallback} (${res.status})`);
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
    async sendPrompt(sessionId, text) {
      const res = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) throw await responseError(res, 'Failed to send prompt');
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
