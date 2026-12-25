import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { SessionStore } from '../src/store.ts';
import type { Checkpoint, SessionInfo } from '../src/types.ts';
import { createTempDir } from './git-repo.ts';

const createDbPath = () => path.join(createTempDir(), 'data', 'reticle.db');

function open(dbPath: string): SessionStore {
  const store = new SessionStore(dbPath);
  onTestFinished(() => store.close());
  return store;
}

/** Use the database directly, while no store has it open. */
function withDb<T>(dbPath: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const session = (id: string, overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  name: `Task ${id}`,
  harness: 'fake',
  repoPath: '/repo',
  worktreePath: `/worktrees/${id}`,
  branch: `reticle/${id}`,
  baseCommit: 'abc',
  acpSessionId: `acp-${id}`,
  planMode: true,
  status: 'idle',
  createdAt: `2026-12-26T00:00:0${id}.000Z`,
  ...overrides,
});
const plan = (id: string): Checkpoint => ({ id, kind: 'plan', plan: `# Plan ${id}` });
const permission = (id: string, rawInput?: unknown): Checkpoint => ({
  id,
  kind: 'permission',
  title: 'rm -rf build',
  toolKind: 'execute',
  rawInput,
  locations: ['/worktrees/1/build'],
});
const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);

it('creates a private database with four STRICT tables', () => {
  const dbPath = createDbPath();
  open(dbPath).close();
  expect(fs.statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
  expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
  withDb(dbPath, (db) => {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
    const tables = db.prepare("SELECT name, strict FROM pragma_table_list WHERE name NOT LIKE 'sqlite_%'").all();
    expect(tables.map(({ name, strict }) => [name, strict]).sort()).toEqual([
      ['checkpoints', 1],
      ['plans', 1],
      ['sessions', 1],
      ['settings', 1],
    ]);
  });
});

/** Turn a database into one from version 1, which had no settings. */
const downgrade = (dbPath: string) =>
  withDb(dbPath, (db) => db.exec('DROP TABLE settings; PRAGMA user_version = 1;'));

it('upgrades a database from version 1 and keeps its Sessions', () => {
  const dbPath = createDbPath();
  const old = open(dbPath);
  old.insertSession({ info: session('1'), prompted: true });
  old.insertCheckpoint('1', plan('p'));
  old.close();
  downgrade(dbPath);

  const store = open(dbPath);
  expect(store.listSessions()).toEqual([{ info: session('1'), prompted: true }]);
  expect(store.getHistory('1')).toMatchObject([plan('p')]);
  store.setSetting('key', 'first');
  store.setSetting('key', 'second');
  store.close();
  withDb(dbPath, (db) => {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 2 });
  });
  const again = open(dbPath);
  expect(again.getSetting('key')).toBe('second');
  expect(again.getSetting('missing')).toBeUndefined();
});

it('leaves a database from version 1 as it is when the upgrade fails', () => {
  const dbPath = createDbPath();
  open(dbPath).close();
  downgrade(dbPath);
  // In the way of the new table.
  withDb(dbPath, (db) => db.exec('CREATE TABLE settings (other TEXT)'));
  expect(() => new SessionStore(dbPath)).toThrow('already exists');
  withDb(dbPath, (db) => {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
  });
});

it('writes safely against a power loss', () => {
  const { db } = open(createDbPath()) as unknown as { db: DatabaseSync };
  expect(db.prepare('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
});

it('refuses a database that is in use, until its owner closes it', () => {
  const dbPath = createDbPath();
  open(dbPath).close();
  // Opened again, not created: the owner must hold the lock before its first write.
  const owner = open(dbPath);
  expect(() => new SessionStore(dbPath)).toThrow(`Another Reticle daemon already uses ${dbPath}`);
  owner.insertSession({ info: session('1'), prompted: false });
  owner.close();
  owner.close();
  expect(open(dbPath).listSessions()).toHaveLength(1);
});

it('refuses a database from a newer version and leaves it as it is', () => {
  const dbPath = createDbPath();
  open(dbPath).close();
  withDb(dbPath, (db) => db.exec('PRAGMA user_version = 3'));
  expect(() => new SessionStore(dbPath)).toThrow('has schema version 3, but this daemon supports only 2');
  withDb(dbPath, (db) => {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 3 });
  });
});

it('keeps the history of a Session when it changes, and deletes it with the Session', () => {
  const dbPath = createDbPath();
  const store = open(dbPath);
  store.insertSession({ info: session('2'), prompted: false });
  store.insertSession({ info: session('1', { acpSessionId: undefined }), prompted: false });
  expect(store.listSessions().map(({ info }) => info.id)).toEqual(['1', '2']);

  store.insertCheckpoint('1', plan('p'));
  store.insertCheckpoint('1', permission('q', { command: 'rm -rf build' }));
  store.insertCheckpoint('2', plan('other'));
  store.decideCheckpoint('p', 'revised');
  // Too late: the first decision stands.
  store.decideCheckpoint('p', 'expired');

  const changed = session('1', { acpSessionId: 'new', planMode: false, status: 'running' });
  store.updateSession({ info: changed, prompted: true });
  expect(store.listSessions()[0]).toEqual({ info: changed, prompted: true });
  expect(store.getHistory('1')).toEqual([
    { ...plan('p'), decision: 'revised', createdAt: time, decidedAt: time },
    { ...permission('q', { command: 'rm -rf build' }), createdAt: time },
  ]);

  store.deleteSession('1');
  expect(store.getHistory('1')).toEqual([]);
  expect(store.getHistory('2')).toHaveLength(1);
  store.close();
  withDb(dbPath, (db) => {
    expect(db.prepare('SELECT checkpoint_id, decision FROM plans').all()).toEqual([
      { checkpoint_id: 'other', decision: null },
    ]);
  });
});

it('disconnects every Session and expires open Checkpoints after a restart', () => {
  const dbPath = createDbPath();
  const store = open(dbPath);
  store.insertSession({ info: session('1', { status: 'waiting' }), prompted: true });
  store.insertSession({ info: session('2', { status: 'errored' }), prompted: false });
  for (const checkpoint of [plan('decided'), plan('open'), permission('asked')]) {
    store.insertCheckpoint('1', checkpoint);
  }
  store.decideCheckpoint('decided', 'approved');

  store.recoverAfterRestart();
  expect(store.listSessions().map(({ info, prompted }) => [info.status, prompted])).toEqual([
    ['disconnected', true],
    ['disconnected', false],
  ]);
  expect(store.getHistory('1')).toMatchObject([
    { id: 'decided', decision: 'approved' },
    { id: 'open', decision: 'expired', decidedAt: time },
    { id: 'asked', decision: 'expired', decidedAt: time },
  ]);
  store.close();
  withDb(dbPath, (db) => {
    const decisions = db.prepare('SELECT decision FROM plans ORDER BY rowid').all();
    expect(decisions).toEqual([{ decision: 'approved' }, { decision: 'expired' }]);
  });
});

it('stores a marker instead of tool input above 64 KB', () => {
  const store = open(createDbPath());
  store.insertSession({ info: session('1'), prompted: true });
  // The limit is in bytes: "é" has two, and the quotes add two more.
  const fits = 'é'.repeat(32 * 1024 - 1);
  store.insertCheckpoint('1', permission('fits', fits));
  store.insertCheckpoint('1', permission('large', `${fits}x`));
  store.insertCheckpoint('1', permission('none'));
  expect(store.getHistory('1').map((entry) => entry.kind === 'permission' && entry.rawInput)).toEqual([
    fits,
    { truncated: true, originalBytes: 64 * 1024 + 1 },
    undefined,
  ]);
});
