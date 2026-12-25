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

export interface HarnessSpawnConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}
