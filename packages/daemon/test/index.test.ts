import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { CheckpointHistoryEntry, DaemonEvent, SessionInfo } from '../src/types.ts';
import { createTempDir, createTempRepo } from './git-repo.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const fakeHarness = fileURLToPath(new URL('fixtures/fake-acp-harness.mjs', import.meta.url));

/** A PATH with git only, to make sure the test never starts a real Harness. */
function gitOnlyPath(): string {
  const bin = createTempDir();
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return bin;
}

/** Run the real daemon. Every daemon with the same `env.HOME` shares its data. */
async function startDaemon(env: Record<string, string>) {
  const daemon = spawn(process.execPath, ['--experimental-strip-types', entry], {
    env: { RETICLE_PORT: '0', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  onTestFinished(() => void daemon.kill('SIGKILL'));
  const exited = once(daemon, 'exit');
  const [line] = await once(daemon.stdout, 'data');
  const baseUrl = String(line).match(/http:\S+/)![0];
  return {
    baseUrl,
    async stop(signal: NodeJS.Signals): Promise<unknown[]> {
      daemon.kill(signal);
      return exited;
    },
    closeStdin: () => void daemon.stdin.end(),
    exited,
  };
}

it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
  'runs under Node type stripping and stops on %s',
  async (signal) => {
    const home = createTempDir();
    const bin = gitOnlyPath();
    // Without this, the daemon would find an adapter that is installed next to Node.
    fs.writeFileSync(path.join(bin, 'claude-agent-acp'), '#!/bin/sh\necho broken adapter >&2\nexit 1\n', {
      mode: 0o755,
    });
    const { baseUrl, stop } = await startDaemon({
      PATH: bin,
      HOME: home,
      INIT_CWD: createTempRepo(),
    });

    const created = await fetch(`${baseUrl}/api/sessions`, { method: 'POST' });
    expect(created.status).toBe(502);
    expect(await created.json()).toEqual({ error: expect.stringContaining('broken adapter') });
    expect(await (await fetch(`${baseUrl}/api/sessions`)).json()).toEqual({ sessions: [] });
    // The worktree root is under HOME, and the failed Session left nothing in it.
    expect(fs.readdirSync(path.join(home, '.reticle', 'worktrees'))).toEqual([]);

    expect(await stop(signal)).toEqual([0, null]);
  },
);

describe('daemon restart', () => {
  function setUp() {
    const home = createTempDir();
    const bin = gitOnlyPath();
    const repo = createTempRepo();
    const installHarness = (flags = '') =>
      fs.writeFileSync(
        path.join(bin, 'claude-agent-acp'),
        `#!/bin/sh\nexec "${process.execPath}" "${fakeHarness}" ${flags}\n`,
        { mode: 0o755 },
      );
    installHarness();
    const env = { PATH: bin, HOME: home, INIT_CWD: repo, FAKE_HARNESS_DIR: createTempDir() };
    return { home, repo, installHarness, env, start: () => startDaemon(env) };
  }

  const post = (url: string, body: unknown = {}) =>
    fetch(url, { method: 'POST', body: JSON.stringify(body) });
  const list = async (baseUrl: string) =>
    ((await (await fetch(`${baseUrl}/api/sessions`)).json()) as { sessions: SessionInfo[] }).sessions;
  const close = async (url: string) => (await fetch(url, { method: 'DELETE' })).status;

  async function create(baseUrl: string, body: unknown = {}): Promise<SessionInfo> {
    const res = await post(`${baseUrl}/api/sessions`, body);
    expect(res.status).toBe(201);
    return ((await res.json()) as { session: SessionInfo }).session;
  }

  async function historyOf(url: string): Promise<CheckpointHistoryEntry[]> {
    const res = await fetch(`${url}/history`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { checkpoints: CheckpointHistoryEntry[] }).checkpoints;
  }

  /** Prompt the only Session, and wait for `status`. */
  async function prompt(baseUrl: string, id: string, text: string, status: SessionInfo['status'] = 'idle') {
    expect((await post(`${baseUrl}/api/sessions/${id}/prompt`, { text })).status).toBe(202);
    return waitFor(baseUrl, status);
  }

  const waitFor = (baseUrl: string, status: SessionInfo['status'], previousCheckpoint?: string) =>
    vi.waitFor(async () => {
      const [session] = await list(baseUrl);
      expect(session.status).toBe(status);
      expect(session.checkpoint?.id ?? null).not.toBe(previousCheckpoint);
      return session;
    });

  async function listenTo(baseUrl: string): Promise<DaemonEvent[]> {
    const events: DaemonEvent[] = [];
    const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws`);
    ws.on('message', (data) => events.push(JSON.parse(String(data))));
    ws.on('error', () => {});
    onTestFinished(() => ws.terminate());
    await once(ws, 'open');
    return events;
  }

  it.each(['SIGTERM', 'SIGHUP', 'SIGKILL'] as const)(
    'keeps a Session with its history over %s, and resumes its conversation',
    async (signal) => {
      const { home, env, start } = setUp();
      const first = await start();
      const created = await create(first.baseUrl, { name: 'Fix login' });
      const { id } = created;

      await prompt(first.baseUrl, id, 'chat-marker');
      const asked = await prompt(first.baseUrl, id, 'permission', 'waiting');
      await post(`${first.baseUrl}/api/sessions/${id}/checkpoint`, {
        checkpointId: asked.checkpoint!.id,
        decision: 'approve',
      });
      await waitFor(first.baseUrl, 'idle');
      const planned = await prompt(first.baseUrl, id, 'plan', 'waiting');
      await post(`${first.baseUrl}/api/sessions/${id}/checkpoint`, {
        checkpointId: planned.checkpoint!.id,
        decision: 'revise',
        feedback: 'smaller',
      });
      await waitFor(first.baseUrl, 'waiting', planned.checkpoint!.id);
      expect(await first.stop(signal)).toEqual(signal === 'SIGKILL' ? [null, 'SIGKILL'] : [0, null]);

      // Only the Harness keeps the conversation.
      const dataDir = path.join(home, '.reticle');
      const stored = fs
        .readdirSync(dataDir)
        .filter((name) => name.startsWith('reticle.db'))
        .map((name) => fs.readFileSync(path.join(dataDir, name), 'latin1'))
        .join('');
      expect(stored).toContain('Fix login');
      expect(stored).not.toContain('chat-marker');
      expect(fs.readdirSync(env.FAKE_HARNESS_DIR)).toEqual([`${created.acpSessionId}.jsonl`]);

      const { baseUrl } = await start();
      const url = `${baseUrl}/api/sessions/${id}`;
      const recovered = { ...created, status: 'disconnected' };
      expect(await list(baseUrl)).toEqual([recovered]);
      expect(fs.existsSync(created.worktreePath)).toBe(true);
      expect(await historyOf(url)).toMatchObject([
        {
          kind: 'permission',
          title: 'rm -rf build',
          rawInput: { command: 'rm -rf build', timeout: 5 },
          decision: 'approved',
        },
        { kind: 'plan', plan: expect.stringContaining('```mermaid'), decision: 'revised' },
        { kind: 'plan', plan: expect.stringContaining('smaller'), decision: 'expired' },
      ]);

      const events = await listenTo(baseUrl);
      await vi.waitFor(() => expect(events).toEqual([{ type: 'session:status', session: recovered }]));
      expect((await post(`${url}/prompt`, { text: 'hi' })).status).toBe(409);

      const resumed = await post(`${url}/resume`);
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toEqual({ session: { ...created, status: 'idle' } });
      await vi.waitFor(() =>
        expect(events.at(-1)).toMatchObject({ type: 'session:status', session: { status: 'idle' } }),
      );
      const types = events.map(({ type }) => type);
      expect(types.lastIndexOf('session:reset')).toBeLessThan(types.indexOf('session:chunk'));
      expect(types.filter((type) => type === 'session:reset')).toHaveLength(1);
      const output = events.flatMap((e) => (e.type === 'session:chunk' ? [e.text] : [])).join('');
      expect(output).toBe('Echo: chat-markerPermission: once');
      // The replay said that the mode is now "default".
      expect(events.flatMap((e) => (e.type === 'session:status' ? [e.session.planMode] : []))).not.toContain(false);

      // The Harness itself is in plan mode too.
      await prompt(baseUrl, id, 'write notes.txt hi');
      expect(events).toContainEqual({
        type: 'session:error',
        sessionId: id,
        message: expect.stringContaining('Cannot write notes.txt in plan mode'),
      });
    },
  );

  it('resumes a Session without a prompt in a new conversation', async () => {
    const { start } = setUp();
    const first = await start();
    const created = await create(first.baseUrl, { skipPlan: true });
    await first.stop('SIGTERM');

    const second = await start();
    const res = await post(`${second.baseUrl}/api/sessions/${created.id}/resume`);
    expect(res.status).toBe(200);
    const { session } = (await res.json()) as { session: SessionInfo };
    expect(session).toEqual({ ...created, status: 'idle', acpSessionId: expect.any(String) });
    expect(session.acpSessionId).not.toBe(created.acpSessionId);
    await prompt(second.baseUrl, created.id, 'write notes.txt hi');
    expect(fs.existsSync(path.join(created.worktreePath, 'notes.txt'))).toBe(true);
    await second.stop('SIGTERM');

    // The new conversation is the one that comes back.
    const third = await start();
    const again = await post(`${third.baseUrl}/api/sessions/${created.id}/resume`);
    expect(await again.json()).toEqual({ session });
  });

  it.each([
    ['the worktree is missing', 'Worktree is missing'],
    ['the Harness cannot load sessions', 'cannot load an earlier session'],
    ['the Harness lost the conversation', 'No conversation found'],
  ])('marks a Session errored when %s, and still shows its history and closes it', async (problem, message) => {
    const { env, installHarness, start } = setUp();
    const first = await start();
    const { id, worktreePath } = await create(first.baseUrl);
    await prompt(first.baseUrl, id, 'plan', 'waiting');
    await first.stop('SIGTERM');
    if (problem.includes('worktree')) fs.rmSync(worktreePath, { recursive: true });
    else if (problem.includes('cannot')) installHarness('--no-load');
    else fs.rmSync(env.FAKE_HARNESS_DIR, { recursive: true });

    const { baseUrl } = await start();
    const url = `${baseUrl}/api/sessions/${id}`;
    const res = await post(`${url}/resume`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: expect.stringContaining(message) });
    expect(await list(baseUrl)).toMatchObject([{ id, status: 'errored' }]);
    expect(await historyOf(url)).toMatchObject([{ kind: 'plan', decision: 'expired' }]);
    expect(await close(url)).toBe(204);
    expect(await list(baseUrl)).toEqual([]);
  });

  it('closes a Session for good when its source repository is gone', async () => {
    const { repo, start } = setUp();
    const first = await start();
    const { id, worktreePath } = await create(first.baseUrl);
    await first.stop('SIGTERM');
    fs.rmSync(repo, { recursive: true });

    const second = await start();
    expect(await close(`${second.baseUrl}/api/sessions/${id}`)).toBe(204);
    // Git cannot tell whether it holds work to lose.
    expect(fs.existsSync(worktreePath)).toBe(true);
    await second.stop('SIGTERM');
    const third = await start();
    expect(await list(third.baseUrl)).toEqual([]);
  });

  it('links new shared skills at startup, only after consent', async () => {
    const { home, start } = setUp();
    const skills = path.join(home, '.agents', 'skills');
    const links = path.join(home, '.claude', 'skills');
    const addSkill = (name: string) => {
      fs.mkdirSync(path.join(skills, name), { recursive: true });
      fs.writeFileSync(path.join(skills, name, 'SKILL.md'), name);
    };
    fs.mkdirSync(path.join(home, '.claude'));
    addSkill('first');
    await (await start()).stop('SIGTERM');

    const second = await start();
    expect(fs.existsSync(links)).toBe(false);
    const accept = [path.join(links, 'first')];
    expect((await post(`${second.baseUrl}/api/env/consent`, { accept, skip: [] })).status).toBe(200);
    await second.stop('SIGTERM');

    addSkill('second');
    await start();
    expect(fs.readdirSync(links).sort()).toEqual(['first', 'second']);
    expect(fs.realpathSync(path.join(links, 'second'))).toBe(path.join(skills, 'second'));
  });

  it('stops with its Harness when stdin closes, only if the desktop shell asks for it', async () => {
    const { env } = setUp();
    const pidFile = path.join(createTempDir(), 'pid');
    // The shell writes its own pid and variable, then becomes the Harness.
    fs.writeFileSync(
      path.join(env.PATH, 'claude-agent-acp'),
      `#!/bin/sh
echo "$$ $RETICLE_EXIT_ON_STDIN_CLOSE" > "${pidFile}"
exec "${process.execPath}" "${fakeHarness}"
`,
    );

    const plain = await startDaemon(env);
    plain.closeStdin();
    await create(plain.baseUrl);
    expect(await plain.stop('SIGTERM')).toEqual([0, null]);

    const { baseUrl, closeStdin, exited } = await startDaemon({ ...env, RETICLE_EXIT_ON_STDIN_CLOSE: '1' });
    await create(baseUrl);
    const [pid, inherited] = fs.readFileSync(pidFile, 'utf8').replace('\n', '').split(' ');
    expect(inherited).toBe('');
    expect(process.kill(Number(pid), 0)).toBe(true);
    closeStdin();
    expect(await exited).toEqual([0, null]);
    expect(() => process.kill(Number(pid), 0)).toThrow('ESRCH');
  });

  it('does not start a second daemon on the same data', async () => {
    const { env, start } = setUp();
    const { baseUrl } = await start();
    const second = spawn(process.execPath, ['--experimental-strip-types', entry], {
      env: { RETICLE_PORT: '0', ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    onTestFinished(() => void second.kill('SIGKILL'));
    let stderr = '';
    second.stderr.on('data', (chunk) => (stderr += chunk));
    expect(await once(second, 'close')).toEqual([1, null]);
    expect(stderr).toContain('Another Reticle daemon already uses');
    await create(baseUrl);
  });
});
