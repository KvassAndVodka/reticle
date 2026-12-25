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
  /** Root of the checkout the Session's worktree was created from. */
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

export interface HarnessSpawnConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Working directory of the Harness process. Defaults to the daemon's own. */
  cwd?: string;
}
