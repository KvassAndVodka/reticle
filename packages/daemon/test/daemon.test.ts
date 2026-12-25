import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createDaemonServer, type DaemonServerOptions } from '../src/server.ts';
import { SessionManager } from '../src/session-state.ts';
import type { DaemonEvent, SessionInfo } from '../src/types.ts';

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
    const daemon = createDaemonServer({
      sessionManager: new SessionManager(),
      defaultHarness,
      ...overrides,
    });
    runningDaemons.push(daemon);
    const { port } = await daemon.start();
    return { port, baseUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws` };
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

  async function errorOf(res: Response): Promise<string> {
    return ((await res.json()) as { error: string }).error;
  }

  const statusesOf = (events: DaemonEvent[]) =>
    events.flatMap((e) => (e.type === 'session:status' ? [e.session.status] : []));
  const outputOf = (events: DaemonEvent[]) =>
    events.flatMap((e) => (e.type === 'session:chunk' ? [e.text] : [])).join('');
  const errorsOf = (events: DaemonEvent[]) =>
    events.flatMap((e) => (e.type === 'session:error' ? [e.message] : []));

  describe('non-localhost binding', () => {
    const remote = { host: '0.0.0.0', authToken: 'secret-token' };

    it('requires bearer token auth over HTTP', async () => {
      expect(() =>
        createDaemonServer({ host: '0.0.0.0', sessionManager: new SessionManager(), defaultHarness }),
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
    const { baseUrl, wsUrl } = await startDaemon({ defaultCwd: '/tmp' });
    const { events } = await openWs(wsUrl);

    const session = await createSession(baseUrl, { harness: 'mislabeled' });
    expect(session).toMatchObject({ harness: 'fake', cwd: '/tmp', status: 'idle' });

    const promptRes = await postJson(`${baseUrl}/api/sessions/${session.id}/prompt`, {
      text: 'hello reticle',
    });
    expect(promptRes.status).toBe(202);

    await vi.waitFor(() =>
      expect(statusesOf(events)).toEqual(['initializing', 'idle', 'running', 'idle']),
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
    expect(statusesOf(events)).toEqual(['initializing', 'idle', 'running', 'errored']);
    expect((await postJson(promptUrl, { text: 'hi' })).status).toBe(409);
  });

  it('returns 502 and keeps an errored Session when the Harness cannot start', async () => {
    const { baseUrl } = await startDaemon({
      defaultHarness: { name: 'missing', spawn: { command: 'reticle-no-such-command' } },
    });
    const res = await postJson(`${baseUrl}/api/sessions`, {});
    expect(res.status).toBe(502);
    expect(await errorOf(res)).toContain('ENOENT');

    const list = (await (await fetch(`${baseUrl}/api/sessions`)).json()) as { sessions: SessionInfo[] };
    expect(list.sessions.map((s) => s.status)).toEqual(['errored']);
  });
});
