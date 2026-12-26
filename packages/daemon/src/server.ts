import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { EnvConflictError, EnvRequestError, type EnvManager } from './env-manager.ts';
import { describeHarness, type HarnessRegistry } from './harnesses.ts';
import {
  HarnessStartError,
  SessionNotFoundError,
  SessionStateError,
  type CheckpointResolution,
  type SessionManager,
} from './session-state.ts';
import type { DaemonEvent, SessionHistory } from './types.ts';
import { DirtyWorktreeError, InvalidRepositoryError } from './worktree-manager.ts';

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  /** Repository for Sessions created without a `repoPath`. */
  defaultRepoPath: string;
  sessionManager: SessionManager;
  envManager: EnvManager;
  /** The built web UI. Without it, the daemon serves only the API. */
  webDistDir?: string;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // Pele diagrams carry inline styles.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  // Also allows the WebSocket on the same origin.
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  // Another site must not frame a Checkpoint and trick the user into approving it.
  "frame-ancestors 'none'",
].join('; ');

class BadRequestError extends Error {}

function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host);
}

function isLocalUrl(value: string): boolean {
  try {
    return isLocalHost(new URL(value).hostname.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}

/** Without auth, keep other websites out: DNS rebinding (Host) and cross-origin calls (Origin). */
function isLocalRequest(req: http.IncomingMessage): boolean {
  const { host, origin } = req.headers;
  return isLocalUrl(`http://${host}`) && (origin === undefined || isLocalUrl(origin));
}

function parseRequestUrl(req: http.IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

/** URL path -> file. Requests only look paths up here, so none can reach a file outside `dir`. */
function scanStaticFiles(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.resolve(entry.parentPath, entry.name);
    files.set(encodeURI(`/${path.relative(dir, file).split(path.sep).join('/')}`), file);
  }
  return files;
}

async function sendFile(res: http.ServerResponse, file: string): Promise<void> {
  let content: Buffer;
  try {
    content = await fs.promises.readFile(file);
  } catch {
    // A new build replaced the file after startup.
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  res.writeHead(200, {
    'content-type': MIME_TYPES[path.extname(file)] ?? 'application/octet-stream',
    'content-length': content.length,
    'x-content-type-options': 'nosniff',
    'content-security-policy': CONTENT_SECURITY_POLICY,
  });
  // Node leaves the body out for HEAD.
  res.end(content);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function rejectUpgrade(socket: Duplex, status: number): void {
  socket.on('error', () => {});
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Internal server error';
}

function errorStatus(err: unknown): number {
  if (err instanceof BadRequestError || err instanceof InvalidRepositoryError) return 400;
  if (err instanceof EnvRequestError) return 400;
  if (err instanceof SessionNotFoundError) return 404;
  if (err instanceof SessionStateError || err instanceof DirtyWorktreeError) return 409;
  if (err instanceof EnvConflictError) return 409;
  if (err instanceof HarnessStartError) return 502;
  return 500;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestError('Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function parseCheckpointResolution(body: Record<string, unknown>): CheckpointResolution {
  const { checkpointId, decision, feedback } = body;
  if (typeof checkpointId !== 'string' || !checkpointId) {
    throw new BadRequestError('checkpointId must be a non-empty string');
  }
  if (decision === 'approve' || decision === 'reject') return { checkpointId, decision };
  if (decision !== 'revise') {
    throw new BadRequestError('decision must be "approve", "reject" or "revise"');
  }
  if (typeof feedback !== 'string' || !feedback.trim()) {
    throw new BadRequestError('Feedback must be non-empty');
  }
  return { checkpointId, decision, feedback };
}

function parsePaths(body: Record<string, unknown>, key: string): string[] {
  const value = body[key];
  if (!Array.isArray(value) || !value.every((each) => typeof each === 'string')) {
    throw new BadRequestError(`${key} must be an array of paths`);
  }
  return value;
}

/** The id that the client sent. Without one, the default Harness. */
function parseHarnessId(id: unknown, harnesses: HarnessRegistry): string {
  if (id === undefined) return [...harnesses.keys()][0];
  if (typeof id !== 'string' || !harnesses.has(id)) throw new BadRequestError('Unknown Harness');
  return id;
}

export function createDaemonServer(options: DaemonServerOptions) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const requireAuth = !isLocalHost(host);
  const { harnesses } = options.sessionManager;

  if (requireAuth && !options.authToken) {
    throw new Error(`Refusing to bind to non-localhost "${host}" without authToken`);
  }

  const isAuthorizedHttp = (req: http.IncomingMessage): boolean => {
    if (!requireAuth) return true;
    return req.headers.authorization === `Bearer ${options.authToken}`;
  };

  const isAuthorizedWs = (req: http.IncomingMessage, url: URL): boolean =>
    isAuthorizedHttp(req) || url.searchParams.get('token') === options.authToken;

  const staticFiles = options.webDistDir === undefined ? undefined : scanStaticFiles(options.webDistDir);
  const indexHtml = staticFiles?.get('/index.html');

  /** The static file for a request, or undefined for a 404. */
  const findStaticFile = (req: http.IncomingMessage, url: URL): string | undefined => {
    const file = staticFiles?.get(url.pathname);
    if (file) return file;
    // A dot is a file extension or a `..`, which `url` no longer shows. No UI route has one.
    const rawPath = (req.url ?? '/').split('?')[0];
    return /\.|%2e/i.test(rawPath) ? undefined : indexHtml;
  };

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();

  wss.on('connection', (socket) => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    // An invalid frame emits 'error', which crashes the process if unhandled. 'close' follows.
    socket.on('error', () => {});
    // A client that reconnects has missed events.
    for (const session of options.sessionManager.listSessions()) {
      socket.send(JSON.stringify({ type: 'session:status', session } satisfies DaemonEvent));
    }
  });

  const unsubscribe = options.sessionManager.onEvent((event) => {
    const payload = JSON.stringify(event);
    for (const client of clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  const server = http.createServer(async (req, res) => {
    const url = parseRequestUrl(req);
    if (!url) {
      sendJson(res, 400, { error: 'Malformed URL' });
      return;
    }
    if (!requireAuth && !isLocalRequest(req)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    const method = req.method ?? 'GET';
    const isApi = /^\/(api|ws)(\/|$)/.test(url.pathname);
    // Public also when auth is required: a browser cannot send the token when it opens a page.
    if (staticFiles && !isApi && (method === 'GET' || method === 'HEAD')) {
      const file = findStaticFile(req, url);
      if (file) await sendFile(res, file);
      else sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (!isAuthorizedHttp(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      if (method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/sessions') {
        sendJson(res, 200, { sessions: options.sessionManager.listSessions() });
        return;
      }

      if (method === 'POST' && url.pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const { skipPlan } = body;
        if (skipPlan !== undefined && typeof skipPlan !== 'boolean') {
          throw new BadRequestError('skipPlan must be a boolean');
        }
        const repoPath = typeof body.repoPath === 'string' ? body.repoPath.trim() : '';
        const session = await options.sessionManager.createSession({
          harness: parseHarnessId(body.harness, harnesses),
          repoPath: repoPath || options.defaultRepoPath,
          name: typeof body.name === 'string' ? body.name : undefined,
          skipPlan,
        });
        sendJson(res, 201, { session });
        return;
      }

      const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (method === 'DELETE' && sessionMatch) {
        const force = url.searchParams.get('force') === 'true';
        await options.sessionManager.closeSession(sessionMatch[1], { force });
        res.writeHead(204).end();
        return;
      }

      const diffMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/diff$/);
      if (method === 'GET' && diffMatch) {
        sendJson(res, 200, await options.sessionManager.getSessionDiff(diffMatch[1]));
        return;
      }

      const historyMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/history$/);
      if (method === 'GET' && historyMatch) {
        const checkpoints = options.sessionManager.getHistory(historyMatch[1]);
        sendJson(res, 200, { checkpoints } satisfies SessionHistory);
        return;
      }

      const resumeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/resume$/);
      if (method === 'POST' && resumeMatch) {
        sendJson(res, 200, { session: await options.sessionManager.resumeSession(resumeMatch[1]) });
        return;
      }

      const promptMatch =url.pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
      if (method === 'POST' && promptMatch) {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text : '';
        if (!text.trim()) {
          sendJson(res, 400, { error: 'Prompt text must be non-empty' });
          return;
        }
        options.sessionManager.sendPrompt(promptMatch[1], text);
        sendJson(res, 202, { ok: true });
        return;
      }

      const checkpointMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/checkpoint$/);
      if (method === 'POST' && checkpointMatch) {
        const resolution = parseCheckpointResolution(await readJsonBody(req));
        options.sessionManager.resolveCheckpoint(checkpointMatch[1], resolution);
        sendJson(res, 202, { ok: true });
        return;
      }

      const interjectMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/interject$/);
      if (method === 'POST' && interjectMatch) {
        const { text } = await readJsonBody(req);
        // Blank text is a mistake, not an interrupt: it must not stop a turn.
        if (text !== undefined && (typeof text !== 'string' || !text.trim())) {
          throw new BadRequestError('Interjection text must be non-empty');
        }
        options.sessionManager.interject(interjectMatch[1], text);
        sendJson(res, 202, { ok: true });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/harnesses') {
        sendJson(res, 200, { harnesses: [...harnesses.values()].map(describeHarness) });
        return;
      }

      const harnessMatch = url.pathname.match(/^\/api\/harnesses\/([^/]+)$/);
      if (method === 'PUT' && harnessMatch) {
        const harness = harnesses.get(harnessMatch[1]);
        if (!harness) {
          sendJson(res, 404, { error: 'Unknown Harness' });
          return;
        }
        const { authMode } = await readJsonBody(req);
        if (!harness.setAuthMode) throw new BadRequestError(`${harness.name} has no auth mode`);
        if (authMode !== 'subscription' && authMode !== 'api-key') {
          throw new BadRequestError('authMode must be "subscription" or "api-key"');
        }
        harness.setAuthMode(authMode);
        sendJson(res, 200, { harness: describeHarness(harness) });
        return;
      }

      const { envManager } = options;
      if (method === 'GET' && url.pathname === '/api/env') {
        sendJson(res, 200, envManager.getReport());
        return;
      }

      if (method === 'POST' && url.pathname === '/api/env/consent') {
        const body = await readJsonBody(req);
        if (body.decline !== undefined && body.decline !== true) {
          throw new BadRequestError('decline must be true');
        }
        const report = body.decline
          ? envManager.decline()
          : envManager.accept(parsePaths(body, 'accept'), parsePaths(body, 'skip'));
        sendJson(res, 200, report);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/env/sync') {
        const body = await readJsonBody(req);
        sendJson(res, 200, envManager.sync(body.targets === undefined ? [] : parsePaths(body, 'targets')));
        return;
      }

      const ruleMatch = url.pathname.match(/^\/api\/env\/rules\/([^/]+)$/);
      if (method === 'GET' && ruleMatch) {
        sendJson(res, 200, envManager.getRule(ruleMatch[1]));
        return;
      }

      if (method === 'PUT' && ruleMatch) {
        const { content, expectedRevision } = await readJsonBody(req);
        if (typeof content !== 'string') throw new BadRequestError('content must be a string');
        if (expectedRevision !== null && typeof expectedRevision !== 'string') {
          throw new BadRequestError('expectedRevision must be a string, or null for a new file');
        }
        sendJson(res, 200, envManager.saveRule(ruleMatch[1], content, expectedRevision));
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, errorStatus(err), { error: errorMessage(err) });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = parseRequestUrl(req);
    if (!url) return rejectUpgrade(socket, 400);
    if (!requireAuth && !isLocalRequest(req)) return rejectUpgrade(socket, 403);
    if (url.pathname !== '/ws' || !isAuthorizedWs(req, url)) return rejectUpgrade(socket, 401);
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  return {
    async start(): Promise<AddressInfo> {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      return server.address() as AddressInfo;
    },
    async stop(): Promise<void> {
      unsubscribe();
      const wssClosed = new Promise<void>((resolve) => wss.close(() => resolve()));
      for (const client of clients) client.terminate();
      await options.sessionManager.closeAll();
      await wssClosed;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // A stalled request must not block shutdown.
        server.closeAllConnections();
      });
    },
    address(): AddressInfo | null {
      const addr = server.address();
      return addr && typeof addr === 'object' ? addr : null;
    },
  };
}
