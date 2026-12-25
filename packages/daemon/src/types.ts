export type SessionStatus = 'initializing' | 'planning' | 'running' | 'waiting' | 'idle' | 'errored';

export interface SessionInfo {
  id: string;
  name: string;
  harness: string;
  /** Root of the checkout the Session's worktree was created from. */
  repoPath: string;
  branch: string;
  worktreePath: string;
  status: SessionStatus;
  acpSessionId?: string;
  createdAt: string;
}

export type DaemonEvent =
  | { type: 'session:status'; session: SessionInfo }
  | { type: 'session:chunk'; sessionId: string; text: string }
  | { type: 'session:error'; sessionId: string; message: string }
  | { type: 'session:closed'; sessionId: string };

export interface HarnessSpawnConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Working directory of the Harness process. Defaults to the daemon's own. */
  cwd?: string;
}
