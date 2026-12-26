/**
 * Runs Reticle against the real Claude Code adapter. Opt-in: `npm run smoke:claude` uses your own
 * sign-in and a few model turns. `npm run smoke:claude -- --signed-out` uses no model.
 *
 * All of Reticle's data goes to a temporary folder. Claude Code itself still saves the
 * conversation in its own config folder, as for any other session.
 */
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { AcpClient } from '../src/acp-client.ts';
import { createHarnessRegistry } from '../src/harnesses.ts';
import { SessionManager } from '../src/session-state.ts';
import { SessionStore } from '../src/store.ts';
import type { Checkpoint, ClaudeAuthMode, HarnessSpawnConfig, SessionInfo } from '../src/types.ts';
import { WorktreeManager } from '../src/worktree-manager.ts';

const HARNESS = 'claude-code';
const TURN_TIMEOUT_MS = 180_000;
const MCP_TIMEOUT_MS = 15_000;
/** Every way to give Claude Code a credential through the environment. */
const CREDENTIAL_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
];
/** A stdio MCP server without tools. It creates the file in its argument when a client connects. */
const MARKER_SERVER = `
import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = { tools: [] };
  if (method === 'initialize') {
    writeFileSync(process.argv[2], '');
    const serverInfo = { name: 'reticle-smoke', version: '1.0.0' };
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo };
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});
`;

const cleanups: Array<() => unknown> = [];
async function cleanUp(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()!();
}

const pass = (message: string) => console.log(`ok   ${message}`);
const info = (message: string) => console.log(`info ${message}`);
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
  pass(message);
}

/** Both auth modes without any credential: the adapter must ask for one, and use no model. */
async function smokeSignedOut(root: string): Promise<void> {
  const store = new SessionStore(path.join(root, 'reticle.db'));
  cleanups.push(() => store.close());
  const claude = createHarnessRegistry(store).get(HARNESS)!;
  const modes: ClaudeAuthMode[] = ['subscription', 'api-key'];
  const configs = modes.map((mode) => {
    claude.setAuthMode!(mode);
    return claude.spawn();
  });
  await Promise.all(modes.map((mode, i) => checkSignedOut(mode, configs[i], path.join(root, mode))));
}

async function checkSignedOut(mode: ClaudeAuthMode, config: HarnessSpawnConfig, configDir: string): Promise<void> {
  fs.mkdirSync(configDir);
  const client = new AcpClient({
    ...config,
    cwd: configDir,
    env: { ...config.env, CLAUDE_CONFIG_DIR: configDir },
    unsetEnv: CREDENTIAL_ENV,
  });
  cleanups.push(() => client.close());
  let step = 'start';
  try {
    await client.start();
    step = 'auth/status';
    const status = await client.checkAuthStatus();
    info(`${mode}: auth/status says "${status}"`);
    // A prompt would use the model.
    if (status === 'authenticated') throw new Error('the adapter still found a credential');
    step = 'session/new';
    const { sessionId } = await client.newSession(configDir);
    step = 'session/prompt';
    await client.prompt(sessionId, 'Reply with OK.');
  } catch (err) {
    const { message } = err as Error;
    if (message !== config.authHelp) throw new Error(`${mode}: ${step} failed: ${message}`);
    pass(`${mode}: ${step} is refused with: ${message}`);
    return;
  }
  throw new Error(`${mode}: a prompt without a credential was not refused`);
}

async function smokeSignedIn(root: string): Promise<void> {
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(repoPath);
  const git = (...args: string[]) => execFileSync('git', ['-C', repoPath, ...args], { stdio: 'pipe' });
  git('init', '--initial-branch=main');
  const identity = ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.com', '-c', 'commit.gpgsign=false'];
  git(...identity, 'commit', '--allow-empty', '-m', 'initial');

  const marker = path.join(root, 'mcp-connected');
  const markerServer = path.join(root, 'marker-server.mjs');
  fs.writeFileSync(markerServer, MARKER_SERVER);

  let output = '';
  let chunks = 0;
  const errors: string[] = [];
  let sawEnterPlanMode = false;

  function startDaemon(): SessionManager {
    const store = new SessionStore(path.join(root, 'reticle.db'));
    const manager = new SessionManager(new WorktreeManager(path.join(root, 'worktrees')), store, {
      harnesses: createHarnessRegistry(store),
      loadMcpServers: () => ({
        servers: [{ name: 'reticle-smoke', command: process.execPath, args: [markerServer, marker], env: [] }],
        warnings: [],
      }),
    });
    cleanups.push(() => manager.closeAll());
    manager.onEvent((event) => {
      if (event.type === 'session:error') errors.push(event.message);
      if (event.type !== 'session:chunk') return;
      output += event.text;
      chunks++;
    });
    return manager;
  }

  /** Only what these prompts need, because Claude works on this computer. */
  function isExpected({ title, toolKind, locations }: Extract<Checkpoint, { kind: 'permission' }>, cwd: string) {
    if (title.startsWith('Enter plan mode')) return (sawEnterPlanMode = true);
    const isInside = (file: string) => path.resolve(cwd, file).startsWith(cwd + path.sep);
    return toolKind === 'edit' && locations !== undefined && locations.every(isInside);
  }

  /** Wait until the turn ends or stops at a Plan. Answers permission requests on the way. */
  async function settle(manager: SessionManager, id: string): Promise<SessionInfo> {
    const deadline = Date.now() + TURN_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const session = manager.listSessions().find((each) => each.id === id)!;
      const { status, checkpoint, worktreePath } = session;
      if (errors.length > 0 || status === 'errored') throw new Error(`Session error: ${errors.join(' ')}`);
      if (status === 'idle' || checkpoint?.kind === 'plan') return session;
      if (checkpoint) {
        const decision = isExpected(checkpoint, worktreePath) ? 'approve' : 'reject';
        info(`permission request "${checkpoint.title}": ${decision}`);
        manager.resolveCheckpoint(id, { checkpointId: checkpoint.id, decision });
      }
      await delay(100);
    }
    throw new Error(`The turn did not end within ${TURN_TIMEOUT_MS} ms`);
  }

  async function checkMcpConnected(when: string): Promise<void> {
    const deadline = Date.now() + MCP_TIMEOUT_MS;
    while (!fs.existsSync(marker) && Date.now() < deadline) await delay(100);
    check(fs.existsSync(marker), `Claude connects to the forwarded MCP server ${when}`);
  }

  let manager = startDaemon();
  const { id, planMode, worktreePath } = await manager.createSession({ harness: HARNESS, repoPath });
  check(planMode, 'a Session starts in plan mode');

  const codeword = `heron-${randomInt(1000, 10_000)}`;
  manager.sendPrompt(id, `Remember this codeword: ${codeword}. Do not use tools or plan. Repeat it in one sentence.`);
  await settle(manager, id);
  check(output.includes(codeword), `a turn streams its answer (${chunks} chunks)`);
  await checkMcpConnected('in a new Session');

  manager.sendPrompt(
    id,
    'Plan to create the file hello.txt with the text "hello". No research is needed. Present the Plan with ExitPlanMode.',
  );
  const first = (await settle(manager, id)).checkpoint;
  check(first?.kind === 'plan', 'ExitPlanMode becomes a Plan Checkpoint');
  manager.resolveCheckpoint(id, {
    checkpointId: first.id,
    decision: 'revise',
    feedback: 'Name the file greeting.txt instead. Present the changed Plan with ExitPlanMode.',
  });
  const second = (await settle(manager, id)).checkpoint;
  check(second?.kind === 'plan' && second.plan.includes('greeting.txt'), 'feedback leads to a revised Plan');
  const greeting = path.join(worktreePath, 'greeting.txt');
  check(!fs.existsSync(greeting), 'nothing is written before the approval');
  manager.resolveCheckpoint(id, { checkpointId: second.id, decision: 'approve' });
  await settle(manager, id);
  check(fs.existsSync(greeting), 'the approved Plan is implemented');

  await manager.closeAll();
  fs.rmSync(marker, { force: true });
  output = '';
  manager = startDaemon();
  await manager.resumeSession(id);
  check(output.includes(codeword), 'session/load replays the conversation after a restart');
  output = '';
  manager.sendPrompt(id, 'What was the codeword? Answer with the codeword only, without tools.');
  await settle(manager, id);
  check(output.includes(codeword), 'Claude still knows the conversation');
  await checkMcpConnected('in a resumed Session');

  info(`EnterPlanMode was ${sawEnterPlanMode ? 'seen' : 'not seen. Claude decides when to use it'}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { 'signed-out': { type: 'boolean' } } });
  // The adapter runs in a worktree below this folder, and reports resolved paths.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reticle-smoke-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  process.once('SIGINT', () => void cleanUp().finally(() => process.exit(130)));
  try {
    await (values['signed-out'] ? smokeSignedOut(root) : smokeSignedIn(root));
    console.log('Smoke test passed');
  } finally {
    await cleanUp();
  }
}

if (process.env.CI) {
  console.error('smoke:claude does not run in CI: it needs a real Claude Code, and can use a real account.');
  process.exitCode = 1;
} else {
  await main().catch((err) => {
    console.error(`FAIL ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
