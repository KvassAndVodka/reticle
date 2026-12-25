import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createDaemonServer, type DaemonServerOptions } from '../src/server.ts';
import { SessionManager } from '../src/session-state.ts';
import type { DaemonEvent, SessionInfo } from '../src/types.ts';
import { DirtyWorktreeError, WorktreeManager } from '../src/worktree-manager.ts';
import { createTempDir, createTempRepo, createUnbornRepo, git } from './git-repo.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fakeHarnessPath = path.join(__dirname, 'fixtures', 'fake-acp-harness.mjs');
const defaultHarness = { name: 'fake', spawn: { command: 'node', args: [fakeHarnessPath] } };

describe('Reticle daemon HTTP + WebSocket seam', () => {
  const runningDaemons: Array<ReturnType<typeof createDaemonServer>> = [];

  afterEach(async () => {
    while (runningDaemons.length > 0) {
      await runningDaemons.pop()!.stop();
    }
  });

  async function startDaemon(overrides: Partial<DaemonServerOptions> = {}) {
    const repo = createTempRepo();
    const worktreeRoot = createTempDir();
    const worktreeManager = new WorktreeManager(worktreeRoot);
    const sessionManager = new SessionManager(worktreeManager);
    const daemon = createDaemonServer({
      sessionManager,
      defaultHarness,
      defaultRepoPath: repo,
      ...overrides,
    });
    runningDaemons.push(daemon);
    const { port } = await daemon.start();
    return {
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}/ws`,
      repo,
      worktreeRoot,
      worktreeManager,
      sessionManager,
    };
  }

  async function openWs(url: string, options?: { headers?: Record<string, string>; origin?: string }) {
    const ws = new WebSocket(url, options);
    const events: DaemonEvent[] = [];
    ws.on('message', (data) => events.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return { ws, events };
  }

  function postJson(url: string, body: unknown): Promise<Response> {
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  async function createSession(baseUrl: string, body: unknown = {}): Promise<SessionInfo> {
    const res = await postJson(`${baseUrl}/api/sessions`, body);
    expect(res.status).toBe(201);
    return ((await res.json()) as { session: SessionInfo }).session;
  }

  async function listSessions(baseUrl: string): Promise<SessionInfo[]> {
    return ((await (await fetch(`${baseUrl}/api/sessions`)).json()) as { sessions: SessionInfo[] }).sessions;
  }

  /** Send a prompt and wait until its turn ends. */
  async function runPrompt(baseUrl: string, sessionId: string, text: string): Promise<void> {
    expect((await postJson(`${baseUrl}/api/sessions/${sessionId}/prompt`, { text })).status).toBe(202);
    await vi.waitFor(async () => {
      const session = (await listSessions(baseUrl)).find(({ id }) => id === sessionId);
      expect(session?.status).toBe('idle');
    });
  }

  function closeSession(baseUrl: string, sessionId: string, query = ''): Promise<Response> {
    return fetch(`${baseUrl}/api/sessions/${sessionId}${query}`, { method: 'DELETE' });
  }

  async function errorOf(res: Response): Promise<string> {
    return ((await res.json()) as { error: string }).error;
  }

  const statusesOf = (events: DaemonEvent[]) =>
    events.flatMap((e) => (e.type === 'session:status' ? [e.session.status] : []));
  const outputOf = (events: DaemonEvent[]) =>
    events.flatMap((e) => (e.type === 'session:chunk' ? [e.text] : [])).join('');
  const errorsOf = (events: DaemonEvent[]) =>
    events.flatMap((e) => (e.type === 'session:error' ? [e.message] : []));
  const closedOf = (events: DaemonEvent[]) =>
    events.flatMap((e) => (e.type === 'session:closed' ? [e.sessionId] : []));

  describe('non-localhost binding', () => {
    const remote = { host: '0.0.0.0', authToken: 'secret-token' };

    it('requires bearer token auth over HTTP', async () => {
      expect(() =>
        createDaemonServer({
          host: '0.0.0.0',
          sessionManager: new SessionManager(new WorktreeManager('/unused')),
          defaultHarness,
          defaultRepoPath: '/unused',
        }),
      ).toThrow(/authToken/i);

      const { baseUrl } = await startDaemon(remote);
      expect((await fetch(`${baseUrl}/api/sessions`)).status).toBe(401);

      const auth = await fetch(`${baseUrl}/api/sessions`, {
        headers: { Authorization: 'Bearer secret-token' },
      });
      expect(auth.status).toBe(200);
      expect(await auth.json()).toEqual({ sessions: [] });
    });

    it('requires the token on WebSocket upgrades', async () => {
      const { wsUrl } = await startDaemon(remote);

      await expect(openWs(wsUrl)).rejects.toThrow('401');
      await expect(openWs(`${wsUrl}?token=wrong`)).rejects.toThrow('401');

      const byQuery = await openWs(`${wsUrl}?token=secret-token`);
      expect(byQuery.ws.readyState).toBe(WebSocket.OPEN);
      const byHeader = await openWs(wsUrl, { headers: { Authorization: 'Bearer secret-token' } });
      expect(byHeader.ws.readyState).toBe(WebSocket.OPEN);
    });
  });

  describe('local binding', () => {
    it('rejects cross-origin HTTP requests and WebSocket upgrades', async () => {
      const { baseUrl, wsUrl } = await startDaemon();

      const evil = await fetch(`${baseUrl}/api/sessions`, { headers: { Origin: 'https://evil.example' } });
      expect(evil.status).toBe(403);
      await expect(openWs(wsUrl, { origin: 'https://evil.example' })).rejects.toThrow('403');

      const local = await fetch(`${baseUrl}/api/sessions`, { headers: { Origin: 'http://localhost:5173' } });
      expect(local.status).toBe(200);
      const { ws } = await openWs(wsUrl, { origin: 'http://localhost:5173' });
      expect(ws.readyState).toBe(WebSocket.OPEN);
    });

    it('validates the Host header', async () => {
      const { port } = await startDaemon();
      // fetch() does not allow a custom Host header.
      const statusFor = (host: string) =>
        new Promise<number | undefined>((resolve, reject) => {
          http
            .get({ port, host: '127.0.0.1', path: '/api/health', headers: { host } }, (res) => {
              res.resume();
              resolve(res.statusCode);
            })
            .on('error', reject);
        });

      expect(await statusFor(`evil.example:${port}`)).toBe(403);
      expect(await statusFor(`[::1]:${port}`)).toBe(200);
    });

    it('survives an invalid WebSocket frame', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { ws } = await openWs(wsUrl);
      const closed = new Promise((resolve) => ws.once('close', resolve));
      // Reserved opcode 0x3, sent past the client library's own checks.
      (ws as unknown as { _socket: import('node:net').Socket })._socket.write(
        Buffer.from([0x83, 0x80, 0, 0, 0, 0]),
      );
      await closed;
      expect((await fetch(`${baseUrl}/api/health`)).status).toBe(200);
    });
  });

  it('returns 400 for malformed URLs, bodies and blank prompts', async () => {
    const { baseUrl } = await startDaemon();
    expect((await fetch(`${baseUrl}//`)).status).toBe(400);
    expect((await postJson(`${baseUrl}/api/sessions`, '{nope')).status).toBe(400);
    expect((await postJson(`${baseUrl}/api/sessions`, '[]')).status).toBe(400);
    expect((await postJson(`${baseUrl}/api/sessions/any/prompt`, { text: '  ' })).status).toBe(400);
  });

  it('starts a Session against the fake ACP Harness and streams prompt output over WebSocket', async () => {
    const { baseUrl, wsUrl, repo, worktreeRoot } = await startDaemon();
    const { events } = await openWs(wsUrl);

    const session = await createSession(baseUrl, { harness: 'mislabeled', name: ' Fix login ' });
    const id8 = session.id.slice(0, 8);
    expect(session).toMatchObject({
      name: 'Fix login',
      harness: 'fake',
      repoPath: repo,
      branch: `reticle/fix-login-${id8}`,
      worktreePath: path.join(worktreeRoot, `my-repo-${id8}`),
      status: 'idle',
    });

    const promptRes = await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, {
      text: 'hello reticle',
    });
    expect(promptRes.status).toBe(202);

    await vi.waitFor(() =>
      expect(statusesOf(events)).toEqual(['initializing', 'idle', 'planning', 'idle']),
    );
    expect(outputOf(events)).toBe('Echo: hello reticle');
    expect(errorsOf(events)).toEqual([]);
  });

  it('forwards prompt text untrimmed', async () => {
    const { baseUrl, wsUrl } = await startDaemon();
    const { events } = await openWs(wsUrl);
    const session = await createSession(baseUrl);
    await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, { text: '  indented\n' });
    await vi.waitFor(() => expect(outputOf(events)).toBe('Echo:   indented\n'));
  });

  it('returns 404 when prompting an unknown Session', async () => {
    const { baseUrl } = await startDaemon();
    const res = await postJson(`${baseUrl}/api/sessions/missing/prompt`, { text: 'hi' });
    expect(res.status).toBe(404);
  });

  it('returns 409 when prompting a Session that is already running', async () => {
    const { baseUrl } = await startDaemon();
    const session = await createSession(baseUrl);
    const promptUrl = `${baseUrl}/api/sessions/${session.id}/prompt`;

    expect((await postJson(promptUrl, { text: 'hang' })).status).toBe(202);
    expect((await postJson(promptUrl, { text: 'again' })).status).toBe(409);
  });

  it('marks the Session errored once when the Harness crashes', async () => {
    const { baseUrl, wsUrl } = await startDaemon();
    const { events } = await openWs(wsUrl);
    const session = await createSession(baseUrl);
    const promptUrl = `${baseUrl}/api/sessions/${session.id}/prompt`;

    expect((await postJson(promptUrl, { text: 'crash' })).status).toBe(202);
    await vi.waitFor(() => expect(errorsOf(events)).toHaveLength(1));

    expect(errorsOf(events)).toEqual(['Harness exited with code 3: fake harness crashed']);
    expect(statusesOf(events)).toEqual(['initializing', 'idle', 'planning', 'errored']);
    expect((await postJson(promptUrl, { text: 'hi' })).status).toBe(409);
  });

  it('returns 502 and leaves nothing behind when the Harness cannot start', async () => {
    const { baseUrl, wsUrl, repo, worktreeRoot } = await startDaemon({
      defaultHarness: { name: 'missing', spawn: { command: 'reticle-no-such-command' } },
    });
    const { events } = await openWs(wsUrl);
    const res = await postJson(`${baseUrl}/api/sessions`, {});
    expect(res.status).toBe(502);
    expect(await errorOf(res)).toContain('ENOENT');

    expect(await listSessions(baseUrl)).toEqual([]);
    expect(fs.readdirSync(worktreeRoot)).toEqual([]);
    expect(git(repo, 'branch', '--list', 'reticle/*')).toBe('');
    await vi.waitFor(() => expect(closedOf(events)).toHaveLength(1));
    expect(statusesOf(events)).toEqual(['initializing']);
  });

  it('returns 400 for a directory outside git and for a repository without commits', async () => {
    const { baseUrl } = await startDaemon();
    for (const repoPath of [createTempDir(), createUnbornRepo()]) {
      expect((await postJson(`${baseUrl}/api/sessions`, { repoPath })).status).toBe(400);
    }
    expect(await listSessions(baseUrl)).toEqual([]);
  });

  it('isolates parallel Sessions that write the same file in the same repository', async () => {
    const { baseUrl, repo } = await startDaemon();
    const contents = ['one', 'two', 'three'];
    const sessions = await Promise.all(contents.map(() => createSession(baseUrl, { skipPlan: true })));
    expect(new Set(sessions.map((s) => s.worktreePath)).size).toBe(3);
    expect(new Set(sessions.map((s) => s.branch)).size).toBe(3);

    await Promise.all(sessions.map((s, i) => runPrompt(baseUrl, s.id, `write README.md ${contents[i]}`)));

    expect(
      sessions.map((s) => fs.readFileSync(path.join(s.worktreePath, 'README.md'), 'utf8')),
    ).toEqual(contents);
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('original\n');
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(git(repo, 'branch', '--show-current')).toBe('main');
  });

  describe('Plan mode', () => {
    /** Send a prompt and wait until the Session stops at a Checkpoint. */
    async function runToCheckpoint(baseUrl: string, sessionId: string, text: string) {
      expect((await postJson(`${baseUrl}/api/sessions/${sessionId}/prompt`, { text })).status).toBe(202);
      return waitForCheckpoint(baseUrl, sessionId);
    }

    async function waitForCheckpoint(baseUrl: string, sessionId: string, previousId?: string) {
      return vi.waitFor(async () => {
        const session = (await listSessions(baseUrl)).find(({ id }) => id === sessionId)!;
        expect(session.status).toBe('waiting');
        expect(session.checkpoint!.id).not.toBe(previousId);
        return session.checkpoint!;
      });
    }

    const resolve = (baseUrl: string, sessionId: string, body: unknown) =>
      postJson(`${baseUrl}/api/sessions/${sessionId}/checkpoint`, body);

    const waitForIdle = (events: DaemonEvent[]) =>
      vi.waitFor(() => expect(statusesOf(events).slice(2)).toContain('idle'));

    const has = (session: SessionInfo, file: string) => fs.existsSync(path.join(session.worktreePath, file));

    it('starts in plan mode, where the Harness refuses to write', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      expect(session).toMatchObject({ status: 'idle', planMode: true });

      await runPrompt(baseUrl, session.id, 'write notes.txt hi');
      expect(errorsOf(events)).toEqual([expect.stringContaining('Cannot write notes.txt in plan mode')]);
      expect(has(session, 'notes.txt')).toBe(false);
    });

    it('writes without a Plan when skipPlan is set', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl, { skipPlan: true });
      expect(session.planMode).toBe(false);

      await runPrompt(baseUrl, session.id, 'write notes.txt hi');
      expect(has(session, 'notes.txt')).toBe(true);
      expect(statusesOf(events)).toEqual(['initializing', 'idle', 'running', 'idle']);
      expect((await postJson(`${baseUrl}/api/sessions`, { skipPlan: 'yes' })).status).toBe(400);
    });

    it('refuses a Harness without plan mode, unless skipPlan is set', async () => {
      const { baseUrl, worktreeRoot } = await startDaemon({
        defaultHarness: { name: 'fake', spawn: { command: 'node', args: [fakeHarnessPath, '--no-plan-mode'] } },
      });
      const res = await postJson(`${baseUrl}/api/sessions`, {});
      expect(res.status).toBe(502);
      expect(await errorOf(res)).toContain('no plan mode');
      expect(await listSessions(baseUrl)).toEqual([]);
      expect(fs.readdirSync(worktreeRoot)).toEqual([]);

      expect(await createSession(baseUrl, { skipPlan: true })).toMatchObject({ status: 'idle' });
    });

    it('waits at a Plan Checkpoint and writes only after approval', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);

      const checkpoint = await runToCheckpoint(baseUrl, session.id, 'plan');
      expect(checkpoint).toEqual({ id: expect.any(String), kind: 'plan', plan: expect.stringContaining('```mermaid') });
      expect(has(session, 'planned.txt')).toBe(false);
      expect((await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, { text: 'hi' })).status).toBe(409);

      const approval = { checkpointId: checkpoint.id, decision: 'approve' };
      const res = await resolve(baseUrl, session.id, approval);
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true });
      await waitForIdle(events);

      expect(has(session, 'planned.txt')).toBe(true);
      expect(statusesOf(events)).toEqual(['initializing', 'idle', 'planning', 'waiting', 'running', 'idle']);
      expect(errorsOf(events)).toEqual([]);
      const [after] = await listSessions(baseUrl);
      expect(after.planMode).toBe(false);
      expect(after).not.toHaveProperty('checkpoint');
      expect((await resolve(baseUrl, session.id, approval)).status).toBe(409);
    });

    it('delivers feedback verbatim and stays in plan mode until the revised Plan is approved', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      const first = await runToCheckpoint(baseUrl, session.id, 'plan');

      const feedback = '  Use *two* files\n  please ';
      const revision = { checkpointId: first.id, decision: 'revise', feedback };
      expect((await resolve(baseUrl, session.id, revision)).status).toBe(202);
      const second = await waitForCheckpoint(baseUrl, session.id, first.id);
      expect(second.plan).toContain(`Revised in plan mode: ${feedback}\n`);
      expect(has(session, 'planned.txt')).toBe(false);

      const stale = await resolve(baseUrl, session.id, { checkpointId: first.id, decision: 'approve' });
      expect(stale.status).toBe(409);
      expect(await errorOf(stale)).toContain('outdated');
      expect((await listSessions(baseUrl))[0].checkpoint).toEqual(second);

      await resolve(baseUrl, session.id, { checkpointId: second.id, decision: 'approve' });
      await waitForIdle(events);
      expect(has(session, 'planned.txt')).toBe(true);
      expect(statusesOf(events)).toEqual([
        'initializing',
        'idle',
        'planning',
        'waiting',
        'planning',
        'waiting',
        'running',
        'idle',
      ]);
    });

    it('stops a running Session at a new Plan before it writes more', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl, { skipPlan: true });

      const { id } = await runToCheckpoint(baseUrl, session.id, 'replan');
      expect(has(session, 'first.txt')).toBe(true);
      expect(has(session, 'second.txt')).toBe(false);

      await resolve(baseUrl, session.id, { checkpointId: id, decision: 'approve' });
      await waitForIdle(events);
      expect(has(session, 'second.txt')).toBe(true);
      expect(statusesOf(events)).toEqual(['initializing', 'idle', 'running', 'waiting', 'running', 'idle']);
    });

    it('returns to plan mode to revise a Plan that arrived outside it', async () => {
      const { baseUrl } = await startDaemon();
      const session = await createSession(baseUrl, { skipPlan: true });
      const first = await runToCheckpoint(baseUrl, session.id, 'replan');

      await resolve(baseUrl, session.id, { checkpointId: first.id, decision: 'revise', feedback: 'smaller' });
      const second = await waitForCheckpoint(baseUrl, session.id, first.id);
      expect(second.plan).toContain('Revised in plan mode: smaller');
      expect((await listSessions(baseUrl))[0].planMode).toBe(true);
      expect(has(session, 'second.txt')).toBe(false);
    });

    it('goes back to idle when a planning turn ends without a Plan', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await runPrompt(baseUrl, session.id, 'what does this do?');
      expect(statusesOf(events)).toEqual(['initializing', 'idle', 'planning', 'idle']);
      expect((await listSessions(baseUrl))[0].planMode).toBe(true);
    });

    it('follows a mode change made by the Harness', async () => {
      const { baseUrl } = await startDaemon();
      const session = await createSession(baseUrl, { skipPlan: true });
      await runPrompt(baseUrl, session.id, 'enter plan mode');
      expect((await listSessions(baseUrl))[0].planMode).toBe(true);
      await runPrompt(baseUrl, session.id, 'enter default mode');
      expect((await listSessions(baseUrl))[0].planMode).toBe(false);
    });

    it('validates Checkpoint requests', async () => {
      const { baseUrl } = await startDaemon();
      const session = await createSession(baseUrl);
      const approve = { checkpointId: 'x', decision: 'approve' };
      expect((await resolve(baseUrl, 'missing', approve)).status).toBe(404);
      expect((await resolve(baseUrl, session.id, approve)).status).toBe(409);

      const { id: checkpointId } = await runToCheckpoint(baseUrl, session.id, 'plan');
      for (const body of [
        { decision: 'approve' },
        { checkpointId },
        { checkpointId, decision: 'maybe' },
        { checkpointId, decision: 'revise' },
        { checkpointId, decision: 'revise', feedback: ' \n' },
      ]) {
        expect((await resolve(baseUrl, session.id, body)).status).toBe(400);
      }
      expect((await listSessions(baseUrl))[0].checkpoint?.id).toBe(checkpointId);
    });

    it('rejects a permission request that is not a Plan and reports it', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl, { skipPlan: true });
      await runPrompt(baseUrl, session.id, 'permission');
      expect(outputOf(events)).toBe('Permission: no');
      expect(errorsOf(events)).toEqual([expect.stringContaining('rm -rf build')]);
      expect(statusesOf(events)).not.toContain('waiting');
    });

    it('closes a Session that waits at a Checkpoint', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await runToCheckpoint(baseUrl, session.id, 'plan');

      expect((await closeSession(baseUrl, session.id)).status).toBe(204);
      // Longer than AcpClient waits before it reports a lost Harness.
      await new Promise((done) => setTimeout(done, 300));
      expect(events.at(-1)).toEqual({ type: 'session:closed', sessionId: session.id });
      expect(errorsOf(events)).toEqual([]);
      expect(fs.existsSync(session.worktreePath)).toBe(false);
    });

    it('clears the Checkpoint when the Harness dies', async () => {
      const { baseUrl, sessionManager } = await startDaemon();
      const session = await createSession(baseUrl);
      const { id } = await runToCheckpoint(baseUrl, session.id, 'plan');
      sessionManager['sessions'].get(session.id)!.client['child']!.kill('SIGKILL');

      await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('errored'));
      expect((await listSessions(baseUrl))[0]).not.toHaveProperty('checkpoint');
      expect((await resolve(baseUrl, session.id, { checkpointId: id, decision: 'approve' })).status).toBe(409);
    });
  });

  describe('closing a Session', () => {
    it('removes a clean worktree and its merged branch', async () => {
      const { baseUrl, wsUrl, repo } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);

      const res = await closeSession(baseUrl, session.id);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe('');

      expect(await listSessions(baseUrl)).toEqual([]);
      expect(fs.existsSync(session.worktreePath)).toBe(false);
      expect(git(repo, 'branch', '--list', 'reticle/*')).toBe('');
      await vi.waitFor(() => expect(closedOf(events)).toEqual([session.id]));
      expect((await closeSession(baseUrl, session.id)).status).toBe(404);
    });

    it.each(['notes.txt', '.env'])('returns 409 and keeps the Session over %s until forced', async (file) => {
      const { baseUrl } = await startDaemon();
      const session = await createSession(baseUrl, { skipPlan: true });
      await runPrompt(baseUrl, session.id, `write ${file} secret`);

      expect((await closeSession(baseUrl, session.id)).status).toBe(409);
      expect((await closeSession(baseUrl, session.id, '?force=1')).status).toBe(409);
      expect(fs.readFileSync(path.join(session.worktreePath, file), 'utf8')).toBe('secret');
      // The Harness still works.
      await runPrompt(baseUrl, session.id, 'still there?');

      expect((await closeSession(baseUrl, session.id, '?force=true')).status).toBe(204);
      expect(fs.existsSync(session.worktreePath)).toBe(false);
    });

    it('closes a running Session without reporting an error', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, { text: 'hang' });

      expect((await closeSession(baseUrl, session.id)).status).toBe(204);
      await vi.waitFor(() => expect(closedOf(events)).toEqual([session.id]));
      // Longer than AcpClient waits before it reports a lost Harness.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(events.at(-1)).toEqual({ type: 'session:closed', sessionId: session.id });
      expect(statusesOf(events)).toEqual(['initializing', 'idle', 'planning']);
      expect(errorsOf(events)).toEqual([]);
    });

    it('keeps an unmerged commit on its branch', async () => {
      const { baseUrl, repo } = await startDaemon();
      const session = await createSession(baseUrl, { skipPlan: true });
      await runPrompt(baseUrl, session.id, 'write work.txt done');
      git(session.worktreePath, 'add', '.');
      git(session.worktreePath, 'commit', '-m', 'work');

      expect((await closeSession(baseUrl, session.id)).status).toBe(204);
      expect(fs.existsSync(session.worktreePath)).toBe(false);
      expect(git(repo, 'show', `${session.branch}:work.txt`)).toBe('done');
    });

    it('keeps an errored Session when the worktree becomes dirty after the check', async () => {
      const { baseUrl, worktreeManager } = await startDaemon();
      const session = await createSession(baseUrl);
      vi.spyOn(worktreeManager, 'removeWorktree').mockRejectedValueOnce(new DirtyWorktreeError('late write'));

      expect((await closeSession(baseUrl, session.id)).status).toBe(409);
      expect(await listSessions(baseUrl)).toMatchObject([{ id: session.id, status: 'errored' }]);
      expect((await closeSession(baseUrl, session.id, '?force=true')).status).toBe(204);
    });

    it('returns 409 while the Session is initializing or already closing', async () => {
      const { baseUrl, sessionManager } = await startDaemon();
      const duringStartup = new Promise<Response>((resolve) => {
        sessionManager.onEvent((event) => {
          if (event.type === 'session:status' && event.session.status === 'initializing') {
            resolve(closeSession(baseUrl, event.session.id, '?force=true'));
          }
        });
      });
      const session = await createSession(baseUrl);
      expect((await duringStartup).status).toBe(409);

      const closes = await Promise.all([
        closeSession(baseUrl, session.id, '?force=true'),
        closeSession(baseUrl, session.id, '?force=true'),
      ]);
      expect(closes.map((res) => res.status).sort()).toEqual([204, 409]);
    });
  });

  describe('daemon shutdown', () => {
    it('stops the Harness and keeps the worktree', async () => {
      const { baseUrl, sessionManager } = await startDaemon();
      const session = await createSession(baseUrl);
      const { pid } = sessionManager['sessions'].get(session.id)!.client['child']!;

      await sessionManager.closeAll();
      expect(() => process.kill(pid!, 0)).toThrow('ESRCH');
      expect(fs.existsSync(session.worktreePath)).toBe(true);
    });

    it('removes a worktree whose creation was still in progress', async () => {
      const { sessionManager, repo, worktreeRoot } = await startDaemon();
      const created = sessionManager.createSession({
        harness: 'fake',
        repoPath: repo,
        spawn: defaultHarness.spawn,
      });
      await Promise.all([
        expect(created).rejects.toThrow('Daemon is shutting down'),
        sessionManager.closeAll(),
      ]);
      expect(fs.readdirSync(worktreeRoot)).toEqual([]);
    });
  });
});
