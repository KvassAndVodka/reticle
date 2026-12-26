import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { createHarnessRegistry, describeHarness } from '../src/harnesses.ts';
import { SessionStore } from '../src/store.ts';
import { createTempDir } from './git-repo.ts';

const { execPath } = process;
/** On PATH, where the daemon's Node is, and the home folder. All start empty, so no test finds a real Harness. */
let pathDir: string;
let nodeDir: string;
let homeDir: string;

beforeEach(() => {
  pathDir = createTempDir();
  nodeDir = createTempDir();
  homeDir = createTempDir();
  vi.stubEnv('PATH', pathDir);
  vi.stubEnv('HOME', homeDir);
  process.execPath = path.join(nodeDir, 'node');
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.execPath = execPath;
});

function install(dir: string, mode = 0o755, name = 'claude-agent-acp'): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '', { mode });
  return file;
}

function openClaude(dbPath = path.join(createTempDir(), 'reticle.db')) {
  const store = new SessionStore(dbPath);
  onTestFinished(() => store.close());
  return { store, dbPath, claude: createHarnessRegistry(store).get('claude-code')! };
}

it('offers the install command, and never npx, while the adapter is missing', () => {
  const { claude } = openClaude();
  const installHint = 'npm install -g @agentclientprotocol/claude-agent-acp@0.119.2';
  expect(describeHarness(claude)).toMatchObject({ available: false, installHint });
  expect(() => claude.spawn()).toThrow(installHint);

  // Neither of these can run.
  install(pathDir, 0o644);
  fs.mkdirSync(path.join(nodeDir, 'claude-agent-acp'));
  expect(claude.isAvailable()).toBe(false);
});

it('finds the adapter on PATH first, then next to Node, also when it is installed later', () => {
  const { claude } = openClaude();
  const nextToNode = install(nodeDir);
  expect(claude.spawn().command).toBe(nextToNode);
  const onPath = install(pathDir);
  expect(claude.spawn().command).toBe(onPath);
  expect(describeHarness(claude)).toMatchObject({ available: true, installHint: undefined });
  // The adapter is a Node script.
  expect(claude.spawn().env).toEqual({ PATH: `${pathDir}${path.delimiter}${nodeDir}` });
});

it('lists agy after Claude Code, and finds it in ~/.local/bin when it is not on PATH', () => {
  const { store } = openClaude();
  const harnesses = createHarnessRegistry(store);
  expect([...harnesses.keys()]).toEqual(['claude-code', 'agy']);
  const agy = harnesses.get('agy')!;
  const installHint = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
  expect(describeHarness(agy)).toEqual({ id: 'agy', name: 'agy', available: false, installHint });
  expect(() => agy.spawn()).toThrow(installHint);

  const localBin = path.join(homeDir, '.local', 'bin');
  fs.mkdirSync(localBin, { recursive: true });
  const inHome = install(localBin, 0o755, 'agy');
  expect(agy.spawn()).toEqual({
    command: inHome,
    args: ['acp'],
    authHelp: 'agy is not signed in. Run `agy` in a terminal, sign in, then send your prompt again.',
  });
  expect(describeHarness(agy)).toEqual({ id: 'agy', name: 'agy', available: true });
  const onPath = install(pathDir, 0o755, 'agy');
  expect(agy.spawn().command).toBe(onPath);
});

it('ignores relative PATH entries', () => {
  const { claude } = openClaude();
  install(pathDir);
  vi.stubEnv('PATH', ['', '.', path.relative(process.cwd(), pathDir)].join(path.delimiter));
  expect(claude.isAvailable()).toBe(false);
});

it('gives each auth mode only its own credential', () => {
  install(pathDir);
  const { claude } = openClaude();
  const subscription = claude.spawn();
  expect(subscription.args).toBeUndefined();
  expect(subscription.unsetEnv).toEqual(['ANTHROPIC_API_KEY']);
  expect(subscription.authHelp).toContain('Run `claude` in a terminal');

  claude.setAuthMode!('api-key');
  expect(claude.spawn()).toMatchObject({
    args: ['--hide-claude-auth'],
    unsetEnv: ['CLAUDE_CODE_OAUTH_TOKEN'],
    authHelp: expect.stringContaining('requires ANTHROPIC_API_KEY'),
  });
});

it('keeps the auth mode in the database, but only says whether there is a key', () => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');
  const { claude, store, dbPath } = openClaude();
  expect(claude.getAuthInfo!()).toEqual({ mode: 'subscription', hasApiKeyEnv: true });
  claude.setAuthMode!('api-key');
  store.close();
  expect(fs.readFileSync(dbPath, 'latin1')).not.toContain('sk-secret');

  vi.stubEnv('ANTHROPIC_API_KEY', '');
  expect(openClaude(dbPath).claude.getAuthInfo!()).toEqual({ mode: 'api-key', hasApiKeyEnv: false });
});
