import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Checkpoint,
  CheckpointDecision,
  CheckpointHistoryEntry,
  SessionInfo,
  SessionStatus,
} from './types.ts';

const SCHEMA_VERSION = 2;
const MAX_RAW_INPUT_BYTES = 64 * 1024;
const SQLITE_BUSY = 5;

const SCHEMA = `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    harness TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    base_commit TEXT NOT NULL,
    acp_session_id TEXT,
    prompted INTEGER NOT NULL,
    plan_mode INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE plans (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    checkpoint_id TEXT NOT NULL,
    markdown TEXT NOT NULL,
    decision TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
  ) STRICT;
  CREATE TABLE checkpoints (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    title TEXT,
    tool_kind TEXT,
    locations TEXT,
    raw_input TEXT,
    decision TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
  ) STRICT;
`;

/** Added in version 2. */
const SETTINGS_SCHEMA = 'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT';

export interface StoredSession {
  info: SessionInfo;
  /** The user sent a prompt. Only then can a Harness load the ACP session again. */
  prompted: boolean;
}

interface SessionRow {
  id: string;
  name: string;
  harness: string;
  repo_path: string;
  worktree_path: string;
  branch: string;
  base_commit: string;
  acp_session_id: string | null;
  prompted: number;
  plan_mode: number;
  status: string;
  created_at: string;
}

interface HistoryRow {
  id: string;
  kind: Checkpoint['kind'];
  title: string | null;
  tool_kind: string | null;
  locations: string | null;
  raw_input: string | null;
  /** Of the Plan, when `kind` is `plan`. */
  markdown: string | null;
  decision: CheckpointDecision | null;
  created_at: string;
  decided_at: string | null;
}

const now = () => new Date().toISOString();

function serializeRawInput(rawInput: unknown): string | null {
  if (rawInput === undefined) return null;
  const json = JSON.stringify(rawInput);
  const originalBytes = Buffer.byteLength(json);
  return originalBytes > MAX_RAW_INPUT_BYTES ? JSON.stringify({ truncated: true, originalBytes }) : json;
}

function toHistoryEntry(row: HistoryRow): CheckpointHistoryEntry {
  const checkpoint: Checkpoint =
    row.kind === 'plan'
      ? { id: row.id, kind: 'plan', plan: row.markdown ?? '' }
      : {
          id: row.id,
          kind: 'permission',
          title: row.title ?? '',
          toolKind: row.tool_kind ?? undefined,
          rawInput: row.raw_input === null ? undefined : JSON.parse(row.raw_input),
          locations: row.locations === null ? undefined : JSON.parse(row.locations),
        };
  return {
    ...checkpoint,
    decision: row.decision ?? undefined,
    createdAt: row.created_at,
    decidedAt: row.decided_at ?? undefined,
  };
}

/**
 * Sessions, Plans and Checkpoint decisions on disk, so that they survive a restart of the daemon.
 *
 * Never holds the conversation itself, which the Harness keeps, or the environment of a Harness.
 * One process at a time: opening a database that another daemon uses throws.
 */
export class SessionStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    // SQLite would create the file with the default permissions.
    if (!existsSync(dbPath)) closeSync(openSync(dbPath, 'a', 0o600));

    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 2000;
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = FULL;
        PRAGMA locking_mode = EXCLUSIVE;
      `);
      // locking_mode keeps the lock that the first write transaction takes, so take it now.
      this.transaction(() => this.migrate(dbPath));
    } catch (err) {
      this.db.close();
      if ((err as { errcode?: number }).errcode !== SQLITE_BUSY) throw err;
      throw new Error(`Another Reticle daemon already uses ${dbPath}`, { cause: err });
    }
  }

  /** After a restart, no Harness runs, and nobody waits for the open Checkpoints. */
  recoverAfterRestart(): void {
    this.transaction(() => {
      const time = now();
      this.db.prepare("UPDATE sessions SET status = 'disconnected', updated_at = ?").run(time);
      for (const table of ['plans', 'checkpoints']) {
        this.db
          .prepare(`UPDATE ${table} SET decision = 'expired', decided_at = ? WHERE decision IS NULL`)
          .run(time);
      }
    });
  }

  /** Oldest first. */
  listSessions(): StoredSession[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY created_at').all();
    return (rows as unknown as SessionRow[]).map((row) => ({
      info: {
        id: row.id,
        name: row.name,
        harness: row.harness,
        repoPath: row.repo_path,
        worktreePath: row.worktree_path,
        branch: row.branch,
        baseCommit: row.base_commit,
        acpSessionId: row.acp_session_id ?? undefined,
        planMode: row.plan_mode === 1,
        status: row.status as SessionStatus,
        createdAt: row.created_at,
      },
      prompted: row.prompted === 1,
    }));
  }

  insertSession({ info, prompted }: StoredSession): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, name, harness, repo_path, worktree_path, branch, base_commit,
           acp_session_id, prompted, plan_mode, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        info.id,
        info.name,
        info.harness,
        info.repoPath,
        info.worktreePath,
        info.branch,
        info.baseCommit,
        info.acpSessionId ?? null,
        Number(prompted),
        Number(info.planMode),
        info.status,
        info.createdAt,
        now(),
      );
  }

  /** Save what can change in a Session. Never a REPLACE: that deletes the row, and its history with it. */
  updateSession({ info, prompted }: StoredSession): void {
    this.db
      .prepare(
        `UPDATE sessions SET acp_session_id = ?, prompted = ?, plan_mode = ?, status = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        info.acpSessionId ?? null,
        Number(prompted),
        Number(info.planMode),
        info.status,
        now(),
        info.id,
      );
  }

  /** Delete a Session with its Plans and Checkpoints. */
  deleteSession(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  insertCheckpoint(sessionId: string, checkpoint: Checkpoint): void {
    const time = now();
    const permission = checkpoint.kind === 'permission' ? checkpoint : undefined;
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO checkpoints (id, session_id, kind, title, tool_kind, locations, raw_input, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          checkpoint.id,
          sessionId,
          checkpoint.kind,
          permission?.title ?? null,
          permission?.toolKind ?? null,
          permission?.locations ? JSON.stringify(permission.locations) : null,
          serializeRawInput(permission?.rawInput),
          time,
        );
      if (checkpoint.kind !== 'plan') return;
      this.db
        .prepare('INSERT INTO plans (id, session_id, checkpoint_id, markdown, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(randomUUID(), sessionId, checkpoint.id, checkpoint.plan, time);
    });
  }

  /** Record the decision on an open Checkpoint, and on its Plan if it has one. */
  decideCheckpoint(checkpointId: string, decision: CheckpointDecision): void {
    const time = now();
    this.transaction(() => {
      for (const [table, key] of [
        ['checkpoints', 'id'],
        ['plans', 'checkpoint_id'],
      ]) {
        this.db
          .prepare(`UPDATE ${table} SET decision = ?, decided_at = ? WHERE ${key} = ? AND decision IS NULL`)
          .run(decision, time, checkpointId);
      }
    });
  }

  /** Every Checkpoint of a Session, oldest first. */
  getHistory(sessionId: string): CheckpointHistoryEntry[] {
    const rows = this.db
      .prepare(
        // By rowid, the order of insertion: two Checkpoints can have the same created_at.
        `SELECT checkpoints.*, plans.markdown
         FROM checkpoints LEFT JOIN plans ON plans.checkpoint_id = checkpoints.id
         WHERE checkpoints.session_id = ? ORDER BY checkpoints.rowid`,
      )
      .all(sessionId);
    return (rows as unknown as HistoryRow[]).map(toHistoryEntry);
  }

  getSetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return (row as { value: string } | undefined)?.value;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  /** Release the database. Safe to call more than once. */
  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private migrate(dbPath: string): void {
    const { user_version: version } = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (version > SCHEMA_VERSION) {
      throw new Error(
        `${dbPath} has schema version ${version}, but this daemon supports only ${SCHEMA_VERSION}. Update Reticle.`,
      );
    }
    // The constructor runs this in a transaction, so an upgrade happens completely or not at all.
    if (version < 1) this.db.exec(SCHEMA);
    if (version < 2) this.db.exec(SETTINGS_SCHEMA);
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  private transaction(run: () => void): void {
    this.db.exec('BEGIN EXCLUSIVE');
    try {
      run();
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
