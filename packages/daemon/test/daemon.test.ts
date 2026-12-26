import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { EnvManager } from '../src/env-manager.ts';
import { createHarnessRegistry, type HarnessRegistry } from '../src/harnesses.ts';
import { createDaemonServer, type DaemonServerOptions } from '../src/server.ts';
import { SessionManager } from '../src/session-state.ts';
import { SessionStore } from '../src/store.ts';
import type {
  CheckpointHistoryEntry,
  DaemonEvent,
  EnvReport,
  HarnessInfo,
  HarnessSpawnConfig,
  Rule,
  SessionDiff,
  SessionInfo,
} from '../src/types.ts';
import { DirtyWorktreeError, WorktreeManager } from '../src/worktree-manager.ts';
import { createTempDir, createTempRepo, createUnbornRepo, git } from './git-repo.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fakeHarnessPath = path.join(__dirname, 'fixtures', 'fake-acp-harness.mjs');
/** A registry with one Harness, `fake`: the fake ACP Harness, unless `spawn` says otherwise. */
const fakeHarnesses = (spawn: Partial<HarnessSpawnConfig> = {}): HarnessRegistry =>
  new Map([
    [
      'fake',
      {
        id: 'fake',
        name: 'Fake',
        isAvailable: () => true,
        spawn: () => ({ command: 'node', args: [fakeHarnessPath], ...spawn }),
      },
    ],
  ]);
const createStore = () => new SessionStore(path.join(createTempDir(), 'reticle.db'));

describe('Reticle daemon HTTP + WebSocket seam', () => {
  const runningDaemons: Array<ReturnType<typeof createDaemonServer>> = [];

  afterEach(async () => {
    while (runningDaemons.length > 0) {
      await runningDaemons.pop()!.stop();
    }
  });

  async function startDaemon({
    cancelTimeoutMs,
    harnesses = () => fakeHarnesses({ env: { FAKE_HARNESS_DIR: createTempDir() } }),
    ...overrides
  }: Partial<DaemonServerOptions> & {
    cancelTimeoutMs?: number;
    harnesses?: (store: SessionStore) => HarnessRegistry;
  } = {}) {
    const repo = createTempRepo();
    const worktreeRoot = createTempDir();
    const worktreeManager = new WorktreeManager(worktreeRoot);
    const store = createStore();
    const homeDir = createTempDir();
    const envManager = new EnvManager(homeDir, store);
    const sessionManager = new SessionManager(worktreeManager, store, {
      cancelTimeoutMs,
      harnesses: harnesses(store),
      loadMcpServers: () => envManager.loadMcpServers(),
    });
    const daemon = createDaemonServer({
      sessionManager,
      envManager,
      defaultRepoPath: repo,
      ...overrides,
    });
    runningDaemons.push(daemon);
    const { port } = await daemon.start();
    return {
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}/ws`,
      homeDir,
      repo,
      worktreeRoot,
      worktreeManager,
      sessionManager,
      store,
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
      const store = createStore();
      expect(() =>
        createDaemonServer({
          host: '0.0.0.0',
          sessionManager: new SessionManager(new WorktreeManager('/unused'), store),
          envManager: new EnvManager('/unused', store),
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

  describe('web UI', () => {
    /** A built UI, with a file next to it that must stay out of reach. */
    function createWebDist(): string {
      const root = createTempDir();
      const dist = path.join(root, 'dist');
      fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(root, 'secret'), 'secret');
      fs.writeFileSync(path.join(dist, 'index.html'), '<p>UI</p>');
      fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'let app;');
      fs.writeFileSync(path.join(dist, 'assets', 'app.css'), 'p {}');
      return dist;
    }

    /** fetch() resolves `..` before it sends the request. */
    const rawGet = (port: number, rawPath: string, headers = {}) =>
      new Promise<{ status?: number; body: string }>((resolve, reject) => {
        http
          .get({ port, host: '127.0.0.1', path: rawPath, headers }, (res) => {
            let body = '';
            res.on('data', (chunk) => (body += chunk));
            res.on('end', () => resolve({ status: res.statusCode, body }));
          })
          .on('error', reject);
      });

    it.each([
      ['/', 'text/html; charset=utf-8', '<p>UI</p>'],
      ['/index.html?x=1', 'text/html; charset=utf-8', '<p>UI</p>'],
      ['/some/route', 'text/html; charset=utf-8', '<p>UI</p>'],
      ['/apiary', 'text/html; charset=utf-8', '<p>UI</p>'],
      ['/assets/app.js', 'text/javascript; charset=utf-8', 'let app;'],
      ['/assets/app.css', 'text/css; charset=utf-8', 'p {}'],
    ])('serves %s', async (urlPath, type, body) => {
      const { baseUrl } = await startDaemon({ webDistDir: createWebDist() });
      const res = await fetch(`${baseUrl}${urlPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(type);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(await res.text()).toBe(body);

      const head = await fetch(`${baseUrl}${urlPath}`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe(String(body.length));
      expect(await head.text()).toBe('');
    });

    it('answers 404 instead of the UI for missing files, API paths and other methods', async () => {
      const dist = createWebDist();
      const { baseUrl } = await startDaemon({ webDistDir: dist });
      for (const urlPath of ['/assets/missing.js', '/missing.css', '/api', '/api/missing', '/ws']) {
        const res = await fetch(`${baseUrl}${urlPath}`);
        expect([urlPath, res.status, await res.json()]).toEqual([urlPath, 404, { error: 'Not found' }]);
      }
      expect((await fetch(baseUrl, { method: 'POST' })).status).toBe(404);

      // A new build can remove a file that was there at startup.
      fs.rmSync(path.join(dist, 'assets', 'app.js'));
      expect((await fetch(`${baseUrl}/assets/app.js`)).status).toBe(404);
    });

    it.each(['/../secret', '/assets/../../secret', '/%2e%2e/secret', '/..%2fsecret', '/%2e%2e%2fsecret'])(
      'does not leave the UI folder for %s',
      async (rawPath) => {
        const { port } = await startDaemon({ webDistDir: createWebDist() });
        const { status, body } = await rawGet(port, rawPath);
        expect(status).toBe(404);
        expect(body).not.toContain('secret');
      },
    );

    it('checks Host and Origin for the UI too', async () => {
      const { baseUrl, port } = await startDaemon({ webDistDir: createWebDist() });
      expect((await rawGet(port, '/', { host: 'evil.example' })).status).toBe(403);
      expect((await fetch(baseUrl, { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    });

    it('is public beyond localhost, while the API still needs the token', async () => {
      const { baseUrl, wsUrl } = await startDaemon({
        host: '0.0.0.0',
        authToken: 'secret-token',
        webDistDir: createWebDist(),
      });
      expect((await fetch(baseUrl)).status).toBe(200);
      expect((await fetch(`${baseUrl}/assets/app.js`)).status).toBe(200);
      for (const urlPath of ['/api', '/api/health', '/api/sessions', '/ws']) {
        expect([urlPath, (await fetch(`${baseUrl}${urlPath}`)).status]).toEqual([urlPath, 401]);
      }
      expect((await fetch(baseUrl, { method: 'POST' })).status).toBe(401);
      await expect(openWs(wsUrl)).rejects.toThrow('401');
      const headers = { Authorization: 'Bearer secret-token' };
      expect((await fetch(`${baseUrl}/api/health`, { headers })).status).toBe(200);
    });

    it('serves only the API without a built UI', async () => {
      const { baseUrl } = await startDaemon();
      expect((await fetch(baseUrl)).status).toBe(404);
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

    const session = await createSession(baseUrl, { name: ' Fix login ' });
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
      harnesses: () => fakeHarnesses({ command: 'reticle-no-such-command' }),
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
        harnesses: () => fakeHarnesses({ args: [fakeHarnessPath, '--no-plan-mode'] }),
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
      expect(second).toMatchObject({ plan: expect.stringContaining(`Revised in plan mode: ${feedback}\n`) });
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
      expect(second).toMatchObject({ plan: expect.stringContaining('Revised in plan mode: smaller') });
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

  // agy ends its turn after it writes a Plan, so no request waits in the Harness.
  describe('Plans that end the turn', () => {
    /** Stop at the Plan of `agy-plan`, and watch what the Harness gets from then on. */
    async function holdPlan(prompt = 'agy-plan') {
      const daemon = await startDaemon();
      const { baseUrl, wsUrl, sessionManager } = daemon;
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      const checkpoint = await runToCheckpoint(baseUrl, session.id, prompt);
      const { client } = sessionManager['sessions'].get(session.id)!;
      return {
        ...daemon,
        events,
        session,
        checkpoint,
        prompt: vi.spyOn(client, 'prompt'),
        setMode: vi.spyOn(client, 'setMode'),
        cancel: vi.spyOn(client, 'cancel'),
        decide: (body: object) => resolve(baseUrl, session.id, { checkpointId: checkpoint.id, ...body }),
        interject: (body: object) => postJson(`${baseUrl}/api/sessions/${session.id}/interject`, body),
        decisions: () => sessionManager.getHistory(session.id).map(({ decision }) => decision),
      };
    }

    it('waits when the turn ends, and goes idle after the approval without a prompt', async () => {
      const held = await holdPlan();
      const { baseUrl, events, session, checkpoint } = held;
      expect(checkpoint).toEqual({ id: expect.any(String), kind: 'plan', plan: '# agy Plan', turnEnded: true });
      expect(outputOf(events)).toBe('Please review the Plan.');
      expect(held.decisions()).toEqual([undefined]);

      let planModeDuringSwitch: boolean | undefined;
      const { client } = held.sessionManager['sessions'].get(session.id)!;
      const setMode = client.setMode.bind(client);
      held.setMode.mockImplementationOnce(async (...args) => {
        planModeDuringSwitch = held.sessionManager.listSessions()[0].planMode;
        held.setMode.mockRestore();
        await setMode(...args);
      });
      const switches = held.setMode.mock.calls;
      expect((await held.decide({ decision: 'approve' })).status).toBe(202);
      await waitForIdle(events);
      expect(switches).toEqual([[session.acpSessionId, 'default']]);
      expect(planModeDuringSwitch).toBe(true);
      expect(held.prompt).not.toHaveBeenCalled();
      expect(held.decisions()).toEqual(['approved']);
      expect(errorsOf(events)).toEqual([]);
      const [after] = await listSessions(baseUrl);
      expect(after.planMode).toBe(false);
      expect(after).not.toHaveProperty('checkpoint');

      // The Harness itself left plan mode too, and the old Plan does not come back.
      await runPrompt(baseUrl, session.id, 'write notes.txt hi');
      expect(fs.existsSync(path.join(session.worktreePath, 'notes.txt'))).toBe(true);
      expect(held.decisions()).toEqual(['approved']);
    });

    it('stays in plan mode when the Harness does not leave it', async () => {
      const held = await holdPlan();
      held.setMode.mockRejectedValueOnce(new Error('no mode change'));
      await held.decide({ decision: 'approve' });
      await waitForIdle(held.events);
      expect(errorsOf(held.events)).toEqual(['no mode change']);
      expect((await listSessions(held.baseUrl))[0].planMode).toBe(true);
      expect(held.prompt).not.toHaveBeenCalled();
    });

    it('sends feedback verbatim in plan mode, and stops at the revised Plan', async () => {
      const held = await holdPlan();
      const { baseUrl, session, checkpoint, events } = held;
      await held.decide({ decision: 'revise', feedback: 'agy-plan-update' });
      const second = await waitForCheckpoint(baseUrl, session.id, checkpoint.id);
      expect(second).toMatchObject({ plan: '# Partial, now full', turnEnded: true });
      expect(held.decisions()).toEqual(['revised', undefined]);

      const feedback = '  Use *two* files\n ';
      await resolve(baseUrl, session.id, { checkpointId: second.id, decision: 'revise', feedback });
      await waitForIdle(events);
      expect(held.prompt.mock.calls).toEqual([
        [session.acpSessionId, 'agy-plan-update'],
        [session.acpSessionId, feedback],
      ]);
      expect(outputOf(events)).toBe(`Please review the Plan.Echo: ${feedback}`);
      expect(held.setMode).not.toHaveBeenCalled();
      expect((await listSessions(baseUrl))[0].planMode).toBe(true);
      expect(held.decisions()).toEqual(['revised', 'revised']);
    });

    it.each([
      ['an interrupt', undefined],
      ['a text Interjection', '  what about *tests*?\n'],
    ])('expires the Plan on %s, without session/cancel', async (_, text) => {
      const held = await holdPlan();
      expect((await held.interject({ text })).status).toBe(202);
      await waitForIdle(held.events);
      expect(held.prompt.mock.calls).toEqual(text === undefined ? [] : [[held.session.acpSessionId, text]]);
      expect(held.cancel).not.toHaveBeenCalled();
      expect(held.setMode).not.toHaveBeenCalled();
      expect(held.decisions()).toEqual(['expired']);
      expect(errorsOf(held.events)).toEqual([]);
      const [after] = await listSessions(held.baseUrl);
      expect(after.planMode).toBe(true);
      expect(after).not.toHaveProperty('checkpoint');
      expect(after).not.toHaveProperty('interrupting');
      expect((await held.decide({ decision: 'approve' })).status).toBe(409);
    });

    it('sends no session/cancel for an Interjection during the mode change', async () => {
      const held = await holdPlan();
      held.setMode.mockImplementationOnce(async () => held.sessionManager.interject(held.session.id, 'go'));
      await held.decide({ decision: 'approve' });
      await waitForIdle(held.events);
      expect(held.cancel).not.toHaveBeenCalled();
      expect(held.prompt.mock.calls).toEqual([[held.session.acpSessionId, 'go']]);
    });

    it('rejects a permission request that arrives while the Plan waits', async () => {
      const held = await holdPlan('agy-plan-background');
      await vi.waitFor(() => expect(outputOf(held.events)).toContain('Permission: no'));
      expect(errorsOf(held.events)).toEqual([expect.stringContaining('outside a turn: too late')]);
      expect((await listSessions(held.baseUrl))[0].checkpoint).toEqual(held.checkpoint);
    });

    it('asks for the full Plan when the Harness sends none', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await runPrompt(baseUrl, session.id, 'agy-plan-missing');
      expect(errorsOf(events)).toEqual([expect.stringContaining('Ask it to show the full Plan')]);
      expect(statusesOf(events)).toEqual(['initializing', 'idle', 'planning', 'idle']);

      // Only for the turn that asked.
      await runPrompt(baseUrl, session.id, 'hello');
      expect(errorsOf(events)).toHaveLength(1);
    });

    it('expires the Plan when the Harness dies, and does not bring it back with the replay', async () => {
      const held = await holdPlan();
      const { baseUrl, session, sessionManager } = held;
      sessionManager['sessions'].get(session.id)!.client['child']!.kill('SIGKILL');
      await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('errored'));
      expect(held.decisions()).toEqual(['expired']);

      expect((await postJson(`${baseUrl}/api/sessions/${session.id}/resume`, {})).status).toBe(200);
      const tracked = sessionManager['sessions'].get(session.id)!;
      expect(tracked.info).toMatchObject({ status: 'idle', planMode: true });
      expect(tracked.info).not.toHaveProperty('checkpoint');
      await runPrompt(baseUrl, session.id, 'hello');
      expect(held.decisions()).toEqual(['expired']);
    });

    it.each([
      ['approve', 'allow'],
      ['reject', 'deny'],
    ])('answers %s with the option id "%s"', async (decision, answer) => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      const { id: checkpointId } = await runToCheckpoint(baseUrl, session.id, 'agy-permission');
      await resolve(baseUrl, session.id, { checkpointId, decision });
      await waitForIdle(events);
      expect(outputOf(events)).toBe(`Permission: ${answer}`);
    });
  });

  describe('permission Checkpoints', () => {
    it.each([
      ['approve', 'once', { skipPlan: true }, 'running'],
      ['reject', 'no', { skipPlan: true }, 'running'],
      ['approve', 'once', {}, 'planning'],
    ])('%s answers with the "%s" option (%o)', async (decision, answer, options, active) => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl, options);

      const checkpoint = await runToCheckpoint(baseUrl, session.id, 'permission');
      expect(checkpoint).toEqual({
        id: expect.any(String),
        kind: 'permission',
        title: 'rm -rf build',
        toolKind: 'execute',
        rawInput: { command: 'rm -rf build', timeout: 5 },
        locations: [path.join(session.worktreePath, 'build')],
      });

      const resolution = { checkpointId: checkpoint.id, decision };
      expect((await resolve(baseUrl, session.id, resolution)).status).toBe(202);
      await waitForIdle(events);
      expect(outputOf(events)).toBe(`Permission: ${answer}`);
      expect(statusesOf(events)).toEqual(['initializing', 'idle', active, 'waiting', active, 'idle']);
      expect(errorsOf(events)).toEqual([]);
      const [after] = await listSessions(baseUrl);
      expect(after.planMode).toBe(session.planMode);
      expect(after).not.toHaveProperty('checkpoint');
      expect((await resolve(baseUrl, session.id, resolution)).status).toBe(409);
    });

    it.each([
      ['plan', { decision: 'reject' }],
      ['permission', { decision: 'revise', feedback: 'no' }],
    ])('returns 409 for a decision that does not fit a %s Checkpoint', async (prompt, body) => {
      const { baseUrl } = await startDaemon();
      const session = await createSession(baseUrl);
      const { id: checkpointId } = await runToCheckpoint(baseUrl, session.id, prompt);
      expect((await resolve(baseUrl, session.id, { checkpointId, ...body })).status).toBe(409);
      expect((await listSessions(baseUrl))[0].checkpoint?.id).toBe(checkpointId);
    });

    it('shows parallel requests one at a time, oldest first', async () => {
      const { baseUrl, wsUrl, sessionManager } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);

      const first = await runToCheckpoint(baseUrl, session.id, 'multi-permission');
      expect(first).toMatchObject({ title: 'first' });
      await vi.waitFor(() => expect(sessionManager['sessions'].get(session.id)!.pending).toHaveLength(2));
      await resolve(baseUrl, session.id, { checkpointId: first.id, decision: 'approve' });
      const [{ status, checkpoint: second }] = await listSessions(baseUrl);
      expect(status).toBe('waiting');
      expect(second).toMatchObject({ title: 'second' });

      await resolve(baseUrl, session.id, { checkpointId: second!.id, decision: 'reject' });
      await waitForIdle(events);
      expect(outputOf(events)).toBe('Permissions: once, no');
      expect(statusesOf(events)).toEqual([
        'initializing',
        'idle',
        'planning',
        'waiting',
        'waiting',
        'planning',
        'idle',
      ]);
    });

    it('moves on when the Harness withdraws the request on screen', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);

      const first = await runToCheckpoint(baseUrl, session.id, 'withdraw-permission');
      expect(first).toMatchObject({ title: 'first' });
      const second = await waitForCheckpoint(baseUrl, session.id, first.id);
      expect(second).toMatchObject({ title: 'second' });

      const approve = (checkpointId: string) =>
        resolve(baseUrl, session.id, { checkpointId, decision: 'approve' });
      expect((await approve(first.id)).status).toBe(409);
      expect((await approve(second.id)).status).toBe(202);
      await waitForIdle(events);
      expect(outputOf(events)).toBe('Permissions: cancelled, once');
    });

    it.each([
      ['arrives while the Session is idle', 'background-permission', 'no'],
      ['cannot be approved once', 'permission-always-only', 'cancelled'],
    ])('rejects and reports a request that %s', async (_, prompt, answer) => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await runPrompt(baseUrl, session.id, prompt);
      await vi.waitFor(() => expect(outputOf(events)).toBe(`Permission: ${answer}`));
      expect(errorsOf(events)).toEqual([expect.stringContaining('rm -rf build')]);
      expect(statusesOf(events)).not.toContain('waiting');
    });
  });

  describe('Interjections', () => {
    const interject = (baseUrl: string, sessionId: string, body: unknown = {}) =>
      postJson(`${baseUrl}/api/sessions/${sessionId}/interject`, body);

    /** Start a turn that streams "Working" and then waits for session/cancel. */
    async function startSlowTurn(baseUrl: string, events: DaemonEvent[], sessionId: string) {
      await postJson(`${baseUrl}/api/sessions/${sessionId}/prompt`, { text: 'slow' });
      await vi.waitFor(() => expect(outputOf(events)).toBe('Working'));
    }

    it('interrupts a running turn and goes idle without another prompt', async () => {
      const { baseUrl, wsUrl, sessionManager } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      const prompt = vi.spyOn(sessionManager['sessions'].get(session.id)!.client, 'prompt');
      await startSlowTurn(baseUrl, events, session.id);

      for (const text of ['   ', '', 5, null]) {
        expect((await interject(baseUrl, session.id, { text })).status).toBe(400);
      }
      expect((await listSessions(baseUrl))[0]).not.toHaveProperty('interrupting');

      const res = await interject(baseUrl, session.id);
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ ok: true });
      await waitForIdle(events);
      expect(events).toContainEqual({
        type: 'session:status',
        session: expect.objectContaining({ status: 'planning', interrupting: true }),
      });
      expect((await listSessions(baseUrl))[0]).not.toHaveProperty('interrupting');
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(outputOf(events)).toBe('Working');
      expect(errorsOf(events)).toEqual([]);

      // Idle: nothing to interrupt, and text is a normal prompt.
      expect((await interject(baseUrl, session.id)).status).toBe(202);
      expect((await listSessions(baseUrl))[0].status).toBe('idle');
      expect((await interject(baseUrl, session.id, { text: 'hi' })).status).toBe(202);
      await vi.waitFor(() => expect(outputOf(events)).toBe('WorkingEcho: hi'));
    });

    it('delivers a text Interjection verbatim as the next prompt', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await startSlowTurn(baseUrl, events, session.id);

      const text = '  use *two* files\n ';
      expect((await interject(baseUrl, session.id, { text })).status).toBe(202);
      await waitForIdle(events);
      expect(outputOf(events)).toBe(`WorkingEcho: ${text}`);
      const turns = events.flatMap((e) =>
        e.type === 'session:status' ? [[e.session.status, e.session.interrupting]] : [],
      );
      expect(turns.slice(2)).toEqual([
        ['planning', undefined],
        ['planning', true],
        ['planning', undefined],
        ['idle', undefined],
      ]);
    });

    it('queues one text at most, and drops it on a pure interrupt', async () => {
      const { baseUrl, wsUrl, sessionManager } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await startSlowTurn(baseUrl, events, session.id);

      // Hold back session/cancel, so that all three requests arrive before the turn ends.
      const { client } = sessionManager['sessions'].get(session.id)!;
      const prompt = vi.spyOn(client, 'prompt');
      vi.spyOn(client, 'cancel').mockResolvedValueOnce();
      expect((await interject(baseUrl, session.id, { text: 'one' })).status).toBe(202);
      const second = await interject(baseUrl, session.id, { text: 'two' });
      expect(second.status).toBe(409);
      expect(await errorOf(second)).toContain('interrupting');
      expect((await interject(baseUrl, session.id)).status).toBe(202);

      await client.cancel(session.acpSessionId!);
      await waitForIdle(events);
      expect(prompt).not.toHaveBeenCalled();
      expect(outputOf(events)).toBe('Working');
    });

    it('cancels every pending permission request, after session/cancel', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      const { id: checkpointId } = await runToCheckpoint(baseUrl, session.id, 'permission');

      expect((await interject(baseUrl, session.id)).status).toBe(202);
      expect((await resolve(baseUrl, session.id, { checkpointId, decision: 'approve' })).status).toBe(409);
      await waitForIdle(events);
      // The fake Harness fails the turn when the answer arrives before session/cancel.
      expect(errorsOf(events)).toEqual([]);
      expect(outputOf(events)).toBe('Permission: cancelled');
      expect((await listSessions(baseUrl))[0]).not.toHaveProperty('checkpoint');
    });

    it('cancels a permission request that arrives after the interrupt', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, { text: 'slow-permission' });
      await interject(baseUrl, session.id);
      await waitForIdle(events);
      expect(outputOf(events)).toBe('Permission: cancelled');
      expect(statusesOf(events)).not.toContain('waiting');
      expect(errorsOf(events)).toEqual([]);
    });

    it('does not send feedback when the interrupt lands during the mode change', async () => {
      const { baseUrl, wsUrl, sessionManager } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl, { skipPlan: true });
      const { client } = sessionManager['sessions'].get(session.id)!;
      const { id: checkpointId } = await runToCheckpoint(baseUrl, session.id, 'replan');

      const prompt = vi.spyOn(client, 'prompt');
      vi.spyOn(client, 'setMode').mockImplementationOnce(async () => sessionManager.interject(session.id));
      await resolve(baseUrl, session.id, { checkpointId, decision: 'revise', feedback: 'smaller' });
      await waitForIdle(events);
      expect(prompt).not.toHaveBeenCalled();
    });

    it('kills a Harness that ignores session/cancel, and keeps the worktree', async () => {
      const { baseUrl, wsUrl, sessionManager } = await startDaemon({ cancelTimeoutMs: 100 });
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl, { skipPlan: true });
      await runPrompt(baseUrl, session.id, 'write work.txt unsaved');
      const { pid } = sessionManager['sessions'].get(session.id)!.client['child']!;

      await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, { text: 'uncancellable' });
      expect((await interject(baseUrl, session.id, { text: 'never sent' })).status).toBe(202);
      await vi.waitFor(() => expect(errorsOf(events)).toEqual(['Harness did not stop within 100ms']));
      const [after] = await listSessions(baseUrl);
      expect(after.status).toBe('errored');
      expect(after).not.toHaveProperty('interrupting');
      await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow('ESRCH'));
      expect(fs.readFileSync(path.join(session.worktreePath, 'work.txt'), 'utf8')).toBe('unsaved');
      expect((await interject(baseUrl, session.id)).status).toBe(409);
      expect(errorsOf(events)).toHaveLength(1);
    });

    it('returns 404 for an unknown Session', async () => {
      const { baseUrl } = await startDaemon();
      expect((await interject(baseUrl, 'missing')).status).toBe(404);
    });
  });

  describe('diff review', () => {
    const getDiff = (baseUrl: string, sessionId: string) => fetch(`${baseUrl}/api/sessions/${sessionId}/diff`);
    const diffOf = async (baseUrl: string, { id }: SessionInfo) => {
      const res = await getDiff(baseUrl, id);
      expect(res.status).toBe(200);
      return (await res.json()) as SessionDiff;
    };

    it('shows what the Harness changed since the Session started', async () => {
      const { baseUrl, repo } = await startDaemon();
      const session = await createSession(baseUrl, { skipPlan: true });
      expect(session.baseCommit).toBe(git(repo, 'rev-parse', 'HEAD'));
      const empty = { files: [], withheld: [], stagedDiffers: [], conflicts: [], unchecked: [] };
      expect(await diffOf(baseUrl, session)).toEqual({ baseCommit: session.baseCommit, ...empty });

      await runPrompt(baseUrl, session.id, 'write notes.txt hi\n');
      git(session.worktreePath, 'add', '.');
      git(session.worktreePath, 'commit', '-m', 'work');
      expect((await diffOf(baseUrl, session)).files).toMatchObject([
        { path: 'notes.txt', status: 'added', hunks: [{ lines: ['+hi'] }] },
      ]);
    });

    it('names other Sessions that changed the same path, idle and errored ones included', async () => {
      const { baseUrl, sessionManager } = await startDaemon();
      const start = (name: string, repoPath?: string) =>
        createSession(baseUrl, { name, repoPath, skipPlan: true });
      const [one, idle, errored] = await Promise.all([start('One'), start('Idle'), start('Errored')]);
      const elsewhere = await start('Elsewhere', createTempRepo());

      for (const session of [one, idle, errored, elsewhere]) {
        await runPrompt(baseUrl, session.id, `write README.md ${session.name}`);
      }
      await runPrompt(baseUrl, one.id, 'write only-one.txt x');
      await runPrompt(baseUrl, idle.id, 'write only-idle.txt x');
      for (const session of [one, idle]) await runPrompt(baseUrl, session.id, 'write .envrc SECRET');
      await postJson(`${baseUrl}/api/sessions/${errored.id}/prompt`, { text: 'crash' });
      await vi.waitFor(() =>
        expect(sessionManager.listSessions().find(({ id }) => id === errored.id)!.status).toBe('errored'),
      );

      const nameOf = ({ id, name }: SessionInfo) => ({ id, name });
      const diff = await diffOf(baseUrl, one);
      expect(diff.files.map((file) => file.path)).toEqual(['README.md', 'only-one.txt']);
      expect(diff.conflicts.map(({ path }) => path)).toEqual(['README.md', '.envrc']);
      expect(diff.conflicts[0].sessions).toHaveLength(2);
      expect(diff.conflicts[0].sessions).toEqual(expect.arrayContaining([nameOf(idle), nameOf(errored)]));
      expect(diff.conflicts[1].sessions).toEqual([nameOf(idle)]);
      expect(diff.unchecked).toEqual([]);
      expect(JSON.stringify(diff)).not.toContain('SECRET');
      // An errored Session still shows its own changes.
      expect((await diffOf(baseUrl, errored)).conflicts[0].sessions).toHaveLength(2);
      expect((await diffOf(baseUrl, elsewhere)).conflicts).toEqual([]);
    });

    it('says which Sessions it could not check', async () => {
      const { baseUrl } = await startDaemon();
      const [one, missing, broken] = await Promise.all(
        ['One', 'Missing', 'Broken'].map((name) => createSession(baseUrl, { name, skipPlan: true })),
      );
      fs.rmSync(missing.worktreePath, { recursive: true });
      fs.rmSync(path.join(broken.worktreePath, '.git'));

      const diff = await diffOf(baseUrl, one);
      expect(diff.unchecked.sort()).toEqual(['Broken', 'Missing']);
      expect(diff.conflicts).toEqual([]);
      const res = await getDiff(baseUrl, missing.id);
      expect(res.status).toBe(500);
      expect(await errorOf(res)).toContain('git');
    });

    it('returns 404 for an unknown Session and 409 while it is initializing', async () => {
      const { baseUrl, sessionManager } = await startDaemon();
      expect((await getDiff(baseUrl, 'missing')).status).toBe(404);
      const duringStartup = new Promise<Response>((resolve) => {
        sessionManager.onEvent((event) => {
          if (event.type === 'session:status' && event.session.status === 'initializing') {
            resolve(getDiff(baseUrl, event.session.id));
          }
        });
      });
      await createSession(baseUrl);
      expect((await duringStartup).status).toBe(409);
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

  // index.test.ts restarts the whole daemon.
  describe('resume', () => {
    const resume = (baseUrl: string, sessionId: string) =>
      postJson(`${baseUrl}/api/sessions/${sessionId}/resume`, {});

    /** Send a prompt that ends the Harness. */
    async function crash(baseUrl: string, sessionId: string) {
      await postJson(`${baseUrl}/api/sessions/${sessionId}/prompt`, { text: 'crash' });
      await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('errored'));
    }

    it('brings back a crashed Session with its conversation', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const session = await createSession(baseUrl);
      await runPrompt(baseUrl, session.id, 'hello');
      await crash(baseUrl, session.id);

      const { events } = await openWs(wsUrl);
      const res = await resume(baseUrl, session.id);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ session });
      await vi.waitFor(() => expect(statusesOf(events)).toEqual(['errored', 'initializing', 'idle']));
      expect(events[2]).toEqual({ type: 'session:reset', sessionId: session.id });
      expect(outputOf(events)).toBe('Echo: hello');
      await runPrompt(baseUrl, session.id, 'again');
      expect(outputOf(events)).toBe('Echo: helloEcho: again');
    });

    it('starts one Harness, however often the user asks', async () => {
      const { baseUrl, sessionManager } = await startDaemon();
      const session = await createSession(baseUrl);
      const { client: original } = sessionManager['sessions'].get(session.id)!;
      expect(await (await resume(baseUrl, session.id)).json()).toEqual({ session });
      expect(sessionManager['sessions'].get(session.id)!.client).toBe(original);

      await crash(baseUrl, session.id);
      const resets: DaemonEvent[] = [];
      sessionManager.onEvent((event) => event.type === 'session:reset' && resets.push(event));
      const results = await Promise.all([resume(baseUrl, session.id), resume(baseUrl, session.id)]);
      expect(results.map((res) => res.status)).toEqual([200, 200]);
      await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('idle'));
      expect(resets).toHaveLength(1);
    });

    it('is not disturbed by the late end of the Harness it replaces', async () => {
      const { baseUrl, sessionManager } = await startDaemon({ cancelTimeoutMs: 50 });
      const session = await createSession(baseUrl);
      const events: DaemonEvent[] = [];
      // At once, while the old Harness is still stopping.
      const resumed = new Promise<SessionInfo>((resolve) => {
        sessionManager.onEvent((event) => {
          events.push(event);
          if (event.type === 'session:error') resolve(sessionManager.resumeSession(session.id));
        });
      });
      await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, { text: 'uncancellable' });
      await postJson(`${baseUrl}/api/sessions/${session.id}/interject`, {});

      expect((await resumed).status).toBe('idle');
      // Longer than AcpClient waits before it reports a lost Harness.
      await new Promise((done) => setTimeout(done, 300));
      expect((await listSessions(baseUrl))[0].status).toBe('idle');
      expect(errorsOf(events)).toEqual(['Harness did not stop within 50ms']);
    });

    it('returns 404 for an unknown Session, and 409 while one is initializing or closing', async () => {
      const { baseUrl, sessionManager } = await startDaemon();
      expect((await resume(baseUrl, 'missing')).status).toBe(404);
      expect((await fetch(`${baseUrl}/api/sessions/missing/history`)).status).toBe(404);
      const duringStartup = new Promise<Response>((resolve) => {
        sessionManager.onEvent((event) => {
          if (event.type === 'session:status' && event.session.status === 'initializing') {
            resolve(resume(baseUrl, event.session.id));
          }
        });
      });
      const session = await createSession(baseUrl);
      expect((await duringStartup).status).toBe(409);

      const closing = sessionManager.closeSession(session.id, { force: true });
      await expect(sessionManager.resumeSession(session.id)).rejects.toThrow('while closing');
      await closing;
    });
  });

  describe('Checkpoint history', () => {
    const historyOf = async (baseUrl: string, sessionId: string) => {
      const res = await fetch(`${baseUrl}/api/sessions/${sessionId}/history`);
      return ((await res.json()) as { checkpoints: CheckpointHistoryEntry[] }).checkpoints;
    };
    const decisionsOf = async (baseUrl: string, sessionId: string) =>
      (await historyOf(baseUrl, sessionId)).map(({ decision }) => decision);

    it('records what the user decided, and nothing as rejected that the user did not reject', async () => {
      const { baseUrl, sessionManager } = await startDaemon();
      const { id } = await createSession(baseUrl);
      const decide = async (prompt: string, decision: string) => {
        const checkpoint = await runToCheckpoint(baseUrl, id, prompt);
        await resolve(baseUrl, id, { checkpointId: checkpoint.id, decision });
        await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('idle'));
        return checkpoint;
      };
      expect(await historyOf(baseUrl, id)).toEqual([]);
      const rejected = await decide('permission', 'reject');
      await decide('plan', 'approve');

      await runToCheckpoint(baseUrl, id, 'permission');
      expect(await decisionsOf(baseUrl, id)).toEqual(['rejected', 'approved', undefined]);
      await postJson(`${baseUrl}/api/sessions/${id}/interject`, {});
      await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('idle'));

      await runToCheckpoint(baseUrl, id, 'permission');
      sessionManager['sessions'].get(id)!.client['child']!.kill('SIGKILL');
      await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('errored'));

      expect(await decisionsOf(baseUrl, id)).toEqual(['rejected', 'approved', 'expired', 'expired']);
      expect((await historyOf(baseUrl, id))[0]).toEqual({
        ...rejected,
        decision: 'rejected',
        createdAt: expect.any(String),
        decidedAt: expect.any(String),
      });
    });

    it('expires a request that the Harness withdraws', async () => {
      const { baseUrl } = await startDaemon();
      const { id } = await createSession(baseUrl);
      const first = await runToCheckpoint(baseUrl, id, 'withdraw-permission');
      await waitForCheckpoint(baseUrl, id, first.id);
      expect(await decisionsOf(baseUrl, id)).toEqual(['expired', undefined]);
    });

    it('gives the Harness no answer that it could not record', async () => {
      const { baseUrl, store, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const { id } = await createSession(baseUrl);
      const checkpoint = await runToCheckpoint(baseUrl, id, 'permission');
      vi.spyOn(store, 'decideCheckpoint').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      const approval = { checkpointId: checkpoint.id, decision: 'approve' };
      expect((await resolve(baseUrl, id, approval)).status).toBe(500);
      expect((await listSessions(baseUrl))[0].checkpoint).toEqual(checkpoint);
      expect((await resolve(baseUrl, id, approval)).status).toBe(202);
      await waitForIdle(events);
      expect(outputOf(events)).toBe('Permission: once');
    });
  });

  // env-manager.test.ts tests what happens on disk.
  describe('shared environment', () => {
    const writeMcp = (homeDir: string, mcpServers: unknown) => {
      fs.mkdirSync(path.join(homeDir, '.agents'), { recursive: true });
      fs.writeFileSync(path.join(homeDir, '.agents', 'mcp.json'), JSON.stringify({ mcpServers }));
    };
    const putRule = (baseUrl: string, name: string, body: unknown) =>
      fetch(`${baseUrl}/api/env/rules/${name}`, { method: 'PUT', body: JSON.stringify(body) });

    it('asks for consent before it creates or syncs anything', async () => {
      const { baseUrl, homeDir } = await startDaemon();
      fs.mkdirSync(path.join(homeDir, '.claude'));
      const env = (await (await fetch(`${baseUrl}/api/env`)).json()) as EnvReport;
      expect(env.consent).toBeNull();
      expect(env.targets.map(({ status }) => status)).toEqual(['missing', 'missing']);
      expect((await postJson(`${baseUrl}/api/env/sync`, {})).status).toBe(409);
      expect(fs.readdirSync(homeDir)).toEqual(['.claude']);

      const consentUrl = `${baseUrl}/api/env/consent`;
      const [skill, link] = env.targets.map((target) => target.path);
      const bad = [
        {},
        { accept: [skill] },
        { accept: 'all', skip: [] },
        { accept: [1], skip: [] },
        { decline: 'yes' },
        { accept: [path.join(homeDir, 'other')], skip: [] },
      ];
      for (const body of bad) expect((await postJson(consentUrl, body)).status).toBe(400);
      expect(fs.readdirSync(homeDir)).toEqual(['.claude']);

      const accepted = await postJson(consentUrl, { accept: [skill], skip: [link] });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({ consent: 'accepted' });
      expect(fs.existsSync(skill)).toBe(true);
      expect(fs.existsSync(link)).toBe(false);

      expect((await postJson(`${baseUrl}/api/env/sync`, { targets: 'all' })).status).toBe(400);
      expect((await postJson(`${baseUrl}/api/env/sync`, { targets: [link] })).status).toBe(200);
      expect(fs.readlinkSync(link)).toBe(path.dirname(skill));

      expect(await (await postJson(consentUrl, { decline: true })).json()).toMatchObject({ consent: 'declined' });
      expect((await postJson(`${baseUrl}/api/env/sync`, {})).status).toBe(409);
    });

    it('reads and saves rules by name only, and refuses an outdated revision', async () => {
      const { baseUrl } = await startDaemon();
      const rule = (await (await fetch(`${baseUrl}/api/env/rules/instructions`)).json()) as Rule;
      expect(rule).toMatchObject({ exists: false, revision: null, content: '' });

      const saved = await putRule(baseUrl, 'instructions', { content: 'Be brief', expectedRevision: null });
      expect(saved.status).toBe(200);
      expect(fs.readFileSync(rule.path, 'utf8')).toBe('Be brief');
      const stale = await putRule(baseUrl, 'instructions', { content: 'Other', expectedRevision: null });
      expect(stale.status).toBe(409);
      expect(await errorOf(stale)).toContain('changed on disk');

      for (const name of ['other', 'constructor', '..%2F..%2F.bashrc']) {
        expect((await fetch(`${baseUrl}/api/env/rules/${name}`)).status).toBe(400);
        expect((await putRule(baseUrl, name, { content: '', expectedRevision: null })).status).toBe(400);
      }
      for (const body of [{ content: 'x' }, { expectedRevision: null }, { content: 1, expectedRevision: null }]) {
        expect((await putRule(baseUrl, 'instructions', body)).status).toBe(400);
      }
      expect(fs.readFileSync(rule.path, 'utf8')).toBe('Be brief');
    });

    it('gives the shared MCP servers to session/new and session/load, and names the ones it skips', async () => {
      const { baseUrl, wsUrl, homeDir } = await startDaemon({
        harnesses: () =>
          fakeHarnesses({
            args: [fakeHarnessPath, '--mcp-http'],
            env: { FAKE_HARNESS_DIR: createTempDir() },
          }),
      });
      const { events } = await openWs(wsUrl);
      writeMcp(homeDir, {
        files: { command: 'mcp-files', args: ['--root', '/'], env: { MODE: 'read' } },
        docs: { url: 'https://docs.example/mcp' },
        old: { type: 'sse', url: 'https://old.example/sse' },
        broken: {},
      });
      const session = await createSession(baseUrl);
      const files = { name: 'files', command: 'mcp-files', args: ['--root', '/'], env: [{ name: 'MODE', value: 'read' }] };
      const docs = { type: 'http', name: 'docs', url: 'https://docs.example/mcp', headers: [] };
      await vi.waitFor(() => expect(errorsOf(events)).toHaveLength(1));
      expect(errorsOf(events)[0]).toContain('"broken" is skipped: command');
      expect(errorsOf(events)[0]).toContain('"old" is skipped: the Harness does not support its transport');
      // Only a warning.
      expect((await listSessions(baseUrl))[0].status).toBe('idle');
      await runPrompt(baseUrl, session.id, 'mcp');
      await vi.waitFor(() => expect(JSON.parse(outputOf(events))).toEqual([files, docs]));

      // Read again for the resumed Session.
      writeMcp(homeDir, { later: { command: 'mcp-later' } });
      await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, { text: 'crash' });
      await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('errored'));
      expect((await postJson(`${baseUrl}/api/sessions/${session.id}/resume`, {})).status).toBe(200);
      events.length = 0;
      await runPrompt(baseUrl, session.id, 'mcp');
      const later = { name: 'later', command: 'mcp-later', args: [], env: [] };
      await vi.waitFor(() => expect(JSON.parse(outputOf(events))).toEqual([later]));
      expect(errorsOf(events)).toEqual([]);
    });

    it('leaves out HTTP servers for a Harness without MCP capabilities', async () => {
      const { baseUrl, wsUrl, homeDir } = await startDaemon();
      const { events } = await openWs(wsUrl);
      writeMcp(homeDir, { docs: { url: 'https://docs.example/mcp' } });
      const session = await createSession(baseUrl);
      await runPrompt(baseUrl, session.id, 'mcp');
      await vi.waitFor(() => expect(outputOf(events)).toBe('[]'));
      expect(errorsOf(events)).toEqual([expect.stringContaining('"docs" is skipped')]);
    });
  });

  // harnesses.test.ts tests the registry itself.
  describe('Harnesses', () => {
    const SIGN_IN = 'Claude Code is not signed in. Run `claude` in a terminal';
    const EMAIL = 'person@example.com';

    afterEach(() => vi.unstubAllEnvs());

    /** Start a daemon with the real registry, and the fake Harness on PATH as Claude's adapter. */
    async function startClaudeDaemon(flags = '') {
      const bin = createTempDir();
      fs.writeFileSync(
        path.join(bin, 'claude-agent-acp'),
        `#!/bin/sh\nexec "${process.execPath}" "${fakeHarnessPath}" ${flags} "$@"\n`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH}`);
      vi.stubEnv('FAKE_HARNESS_DIR', createTempDir());
      // The real one can have Harnesses in ~/.local/bin.
      vi.stubEnv('HOME', createTempDir());
      return { ...(await startDaemon({ harnesses: createHarnessRegistry })), bin };
    }

    const putHarness = (baseUrl: string, id: string, body: unknown) =>
      fetch(`${baseUrl}/api/harnesses/${id}`, { method: 'PUT', body: JSON.stringify(body) });
    const listHarnesses = async (baseUrl: string) => {
      const res = await fetch(`${baseUrl}/api/harnesses`);
      expect(res.status).toBe(200);
      return ((await res.json()) as { harnesses: HarnessInfo[] }).harnesses;
    };

    it('lists Harnesses and stores the auth mode, but never a credential', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');
      const { baseUrl, store } = await startClaudeDaemon();
      const claude = { id: 'claude-code', name: 'Claude Code', available: true };
      const auth = { mode: 'subscription', hasApiKeyEnv: true };
      // By id: agy can be on the PATH of this computer.
      const listedClaude = async () => (await listHarnesses(baseUrl)).find(({ id }) => id === 'claude-code');
      expect((await listHarnesses(baseUrl)).map(({ id }) => id)).toEqual(['claude-code', 'agy']);
      expect(await listedClaude()).toEqual({ ...claude, auth });

      for (const body of [{}, { authMode: 'other' }, { authMode: null }, { authMode: ['api-key'] }]) {
        expect((await putHarness(baseUrl, 'claude-code', body)).status).toBe(400);
      }
      expect((await putHarness(baseUrl, 'missing', { authMode: 'api-key' })).status).toBe(404);
      expect((await putHarness(baseUrl, 'agy', { authMode: 'api-key' })).status).toBe(400);
      expect(await listedClaude()).toEqual({ ...claude, auth });

      const setSetting = vi.spyOn(store, 'setSetting');
      const res = await putHarness(baseUrl, 'claude-code', { authMode: 'api-key' });
      expect(res.status).toBe(200);
      const changed = { ...claude, auth: { ...auth, mode: 'api-key' } };
      expect(await res.json()).toEqual({ harness: changed });
      expect(await listedClaude()).toEqual(changed);
      expect(setSetting.mock.calls).toEqual([['claudeAuthMode', 'api-key']]);
    });

    it('refuses an auth mode for a Harness that has none', async () => {
      const { baseUrl } = await startDaemon();
      expect(await listHarnesses(baseUrl)).toEqual([{ id: 'fake', name: 'Fake', available: true }]);
      expect((await putHarness(baseUrl, 'fake', { authMode: 'api-key' })).status).toBe(400);
    });

    it('starts the Harness that the client asks for', async () => {
      const second = { ...fakeHarnesses().get('fake')!, id: 'second' };
      const { baseUrl } = await startDaemon({ harnesses: () => new Map([...fakeHarnesses(), ['second', second]]) });
      expect((await createSession(baseUrl)).harness).toBe('fake');
      expect((await createSession(baseUrl, { harness: 'second' })).harness).toBe('second');
      for (const harness of ['missing', '', 5, null]) {
        expect((await postJson(`${baseUrl}/api/sessions`, { harness })).status).toBe(400);
      }
      expect(await listSessions(baseUrl)).toHaveLength(2);
    });

    it('returns 502 with the install command when the adapter is missing', async () => {
      const { baseUrl, bin, worktreeRoot } = await startClaudeDaemon();
      const { execPath } = process;
      try {
        fs.rmSync(path.join(bin, 'claude-agent-acp'));
        vi.stubEnv('PATH', bin);
        process.execPath = path.join(bin, 'node');
        const res = await postJson(`${baseUrl}/api/sessions`, {});
        expect(res.status).toBe(502);
        expect(await errorOf(res)).toContain('npm install -g @agentclientprotocol/claude-agent-acp@');
        expect(fs.readdirSync(worktreeRoot)).toEqual([]);
      } finally {
        process.execPath = execPath;
      }
    });

    it('applies a new auth mode to the next create and resume, without a restart', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');
      vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'oauth-secret');
      const { baseUrl, wsUrl } = await startClaudeDaemon();
      const { events } = await openWs(wsUrl);
      const envOf = async (sessionId: string) => {
        events.length = 0;
        await runPrompt(baseUrl, sessionId, 'env');
        await vi.waitFor(() => expect(outputOf(events)).not.toBe(''));
        return JSON.parse(outputOf(events));
      };
      const subscription = { apiKey: false, oauthToken: true, hidesClaudeAuth: false };
      const apiKey = { apiKey: true, oauthToken: false, hidesClaudeAuth: true };

      const first = await createSession(baseUrl);
      expect(await envOf(first.id)).toEqual(subscription);

      await putHarness(baseUrl, 'claude-code', { authMode: 'api-key' });
      expect(await envOf((await createSession(baseUrl)).id)).toEqual(apiKey);
      // The Harness that already runs keeps its credential.
      expect(await envOf(first.id)).toEqual(subscription);

      await postJson(`${baseUrl}/api/sessions/${first.id}/prompt`, { text: 'crash' });
      await vi.waitFor(async () => expect((await listSessions(baseUrl))[0].status).toBe('errored'));
      expect((await postJson(`${baseUrl}/api/sessions/${first.id}/resume`, {})).status).toBe(200);
      expect(await envOf(first.id)).toEqual(apiKey);
    });

    it('warns at the start and at each prompt when Claude is signed out, without the account', async () => {
      const logs = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
      const { baseUrl, wsUrl } = await startClaudeDaemon('--signed-out');
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      expect(session.status).toBe('idle');
      await vi.waitFor(() => expect(errorsOf(events)).toEqual([expect.stringContaining(SIGN_IN)]));

      await runPrompt(baseUrl, session.id, 'hello');
      await vi.waitFor(() => expect(errorsOf(events)).toHaveLength(2));
      expect(errorsOf(events)[1]).toBe(errorsOf(events)[0]);
      expect(JSON.stringify([events, logs.map(({ mock }) => mock.calls)])).not.toContain(EMAIL);
      for (const log of logs) log.mockRestore();
    });

    it('explains API-key mode when there is no key', async () => {
      const { baseUrl } = await startClaudeDaemon('--signed-out');
      await putHarness(baseUrl, 'claude-code', { authMode: 'api-key' });
      const res = await postJson(`${baseUrl}/api/sessions`, {});
      expect(res.status).toBe(502);
      expect(await errorOf(res)).toContain('requires ANTHROPIC_API_KEY');
      expect(await listSessions(baseUrl)).toEqual([]);
    });

    it('does not mention the sign-in for other errors', async () => {
      const { baseUrl, wsUrl } = await startClaudeDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl);
      await runPrompt(baseUrl, session.id, 'write notes.txt hi');
      await vi.waitFor(() => expect(errorsOf(events)).toHaveLength(1));
      expect(errorsOf(events)[0]).toContain('Cannot write notes.txt in plan mode');
      expect(errorsOf(events)[0]).not.toContain('signed in');
    });

    it('says what a rejection of EnterPlanMode does', async () => {
      const { baseUrl, wsUrl } = await startDaemon();
      const { events } = await openWs(wsUrl);
      const session = await createSession(baseUrl, { skipPlan: true });
      const checkpoint = await runToCheckpoint(baseUrl, session.id, 'enter-plan');
      expect(checkpoint).toMatchObject({
        kind: 'permission',
        title: 'Enter plan mode (reject to start implementing now)',
      });
      await resolve(baseUrl, session.id, { checkpointId: checkpoint.id, decision: 'reject' });
      await waitForIdle(events);
      expect(outputOf(events)).toBe('Permission: no');
    });
  });

  describe('daemon shutdown', () => {
    it('writes nothing more when a turn ends because of it', async () => {
      const { baseUrl, sessionManager, store } = await startDaemon();
      const session = await createSession(baseUrl);
      await runToCheckpoint(baseUrl, session.id, 'permission');
      const writes = [vi.spyOn(store, 'updateSession'), vi.spyOn(store, 'decideCheckpoint')];
      const log = vi.spyOn(console, 'error');

      await sessionManager.closeAll();
      // Longer than AcpClient waits before it reports a lost Harness.
      await new Promise((done) => setTimeout(done, 300));
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      log.mockRestore();
    });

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
      const created = sessionManager.createSession({ harness: 'fake', repoPath: repo });
      await Promise.all([
        expect(created).rejects.toThrow('Daemon is shutting down'),
        sessionManager.closeAll(),
      ]);
      expect(fs.readdirSync(worktreeRoot)).toEqual([]);
    });
  });
});
