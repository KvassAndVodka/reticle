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
  /** Never the command, URL, environment or headers: these can hold secrets. */
  mcpServers: Array<{ name: string; transport: 'stdio' | 'http' | 'sse' }>;
  /** Set when the installed Plan skill is older than the one in this version of Reticle. */
  planSkillUpdate?: { shippedVersion: number; shippedContent: string };
}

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

export type DaemonEvent =
  | { type: 'session:status'; session: SessionInfo }
  /** A new Harness takes over. It can replay the output from the start, so drop what is there. */
  | { type: 'session:reset'; sessionId: string }
  | { type: 'session:chunk'; sessionId: string; text: string }
  | { type: 'session:error'; sessionId: string; message: string }
  | { type: 'session:closed'; sessionId: string };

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

export interface HarnessSpawnConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Variables that the Harness must not inherit from the daemon. */
  unsetEnv?: string[];
  /** What the user must do when the Harness says that it is not signed in. */
  authHelp?: string;
  /** Working directory of the Harness process. Defaults to the daemon's own. */
  cwd?: string;
}
