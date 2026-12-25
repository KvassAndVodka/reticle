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
  /** Root of the checkout the Session's worktree was created from. */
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

export interface HarnessSpawnConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Working directory of the Harness process. Defaults to the daemon's own. */
  cwd?: string;
}
