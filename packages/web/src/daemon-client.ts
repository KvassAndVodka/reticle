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
  | {
      id: string;
      kind: 'plan';
      plan: string;
      /** The Harness does not wait for the decision: after an approval, the user must send a prompt. */
      turnEnded?: true;
    }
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

/** Something that Reticle can create in the user's home folder. */
export type EnvTarget = {
  /** Absolute path of what gets created. It also identifies the target. */
  path: string;
  /** The Harness that reads it. Unset when all of them do. */
  harness?: string;
  /** `blocked`: something else is there, and Reticle leaves it alone. */
  status: 'missing' | 'present' | 'blocked';
  /** The user decided about it, or it was there before. Never created again without being asked. */
  handled: boolean;
} & (
  /** After consent, a new `skill-link` is created without asking. */
  | { kind: 'skill-link' | 'link'; source: string }
  | { kind: 'file'; content: string }
);

export interface EnvReport {
  /** Null until the user decides. */
  consent: 'accepted' | 'declined' | null;
  targets: EnvTarget[];
  warnings: string[];
  /** What the user can add to their own files, because Reticle does not edit them. */
  suggestions: Array<{ message: string; snippet: string }>;
  mcpServers: Array<{ name: string; transport: 'stdio' | 'http' | 'sse' }>;
  /** Set when the installed Plan skill is older than the one in this version of Reticle. */
  planSkillUpdate?: { shippedVersion: number; shippedContent: string };
}

export type EnvConsent = { accept: string[]; skip: string[] } | { decline: true };

export type RuleName = 'instructions' | 'reticle-plan';

export interface Rule {
  content: string;
  exists: boolean;
  /** Identifies the content on disk. Null when there is no file. */
  revision: string | null;
  path: string;
  /** These three are set for `reticle-plan` only. */
  shippedVersion?: number;
  shippedContent?: string;
  updateAvailable?: boolean;
}

/** `subscription`: the user's own `claude` sign-in. `api-key`: any other credential, billed per token. */
export type ClaudeAuthMode = 'subscription' | 'api-key';

export interface HarnessInfo {
  id: string;
  name: string;
  /** Installed on this computer. */
  available: boolean;
  /** The command that installs it. Set only when it is not available. */
  installHint?: string;
  /** Unset for a Harness without auth modes. Never holds a credential. */
  auth?: { mode: ClaudeAuthMode; hasApiKeyEnv: boolean };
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
  /** Without `harness`, the daemon uses its default one. */
  createSession(input: {
    harness?: string;
    repoPath?: string;
    name?: string;
    skipPlan?: boolean;
  }): Promise<SessionInfo>;
  /** The default Harness is first. */
  listHarnesses(): Promise<HarnessInfo[]>;
  /** Applies to Sessions that are created or resumed from then on. */
  updateHarness(id: string, settings: { authMode: ClaudeAuthMode }): Promise<HarnessInfo>;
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
  /** The environment that all Harnesses share. Changes nothing on disk. */
  getEnv(): Promise<EnvReport>;
  submitEnvConsent(consent: EnvConsent): Promise<EnvReport>;
  /** Link new skills, and create the targets with these paths. Rejects with status 409 before consent. */
  syncEnv(targets?: string[]): Promise<EnvReport>;
  getRule(name: RuleName): Promise<Rule>;
  /** Rejects with status 409 when the file on disk is no longer `expectedRevision`. */
  saveRule(name: RuleName, content: string, expectedRevision: string | null): Promise<Rule>;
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
    async listHarnesses() {
      const res = await fetch(`${baseUrl}/api/harnesses`);
      if (!res.ok) throw await responseError(res, 'Failed to load Harnesses');
      return ((await res.json()) as { harnesses: HarnessInfo[] }).harnesses;
    },
    async updateHarness(id, settings) {
      const res = await fetch(`${baseUrl}/api/harnesses/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(settings),
      });
      if (!res.ok) throw await responseError(res, 'Failed to save the setting');
      return ((await res.json()) as { harness: HarnessInfo }).harness;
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
    async getEnv() {
      const res = await fetch(`${baseUrl}/api/env`);
      if (!res.ok) throw await responseError(res, 'Failed to load the environment');
      return (await res.json()) as EnvReport;
    },
    async submitEnvConsent(consent) {
      const res = await fetch(`${baseUrl}/api/env/consent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(consent),
      });
      if (!res.ok) throw await responseError(res, 'Failed to save your choice');
      return (await res.json()) as EnvReport;
    },
    async syncEnv(targets) {
      const res = await fetch(`${baseUrl}/api/env/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targets }),
      });
      if (!res.ok) throw await responseError(res, 'Failed to sync the environment');
      return (await res.json()) as EnvReport;
    },
    async getRule(name) {
      const res = await fetch(`${baseUrl}/api/env/rules/${name}`);
      if (!res.ok) throw await responseError(res, 'Failed to load the file');
      return (await res.json()) as Rule;
    },
    async saveRule(name, content, expectedRevision) {
      const res = await fetch(`${baseUrl}/api/env/rules/${name}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content, expectedRevision }),
      });
      if (!res.ok) throw await responseError(res, 'Failed to save the file');
      return (await res.json()) as Rule;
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
