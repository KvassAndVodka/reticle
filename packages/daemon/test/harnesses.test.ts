import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { createHarnessRegistry, describeHarness } from '../src/harnesses.ts';
import { SessionStore } from '../src/store.ts';
import { createTempDir } from './git-repo.ts';

const { execPath } = process;
/** On PATH, and where the daemon's Node is. Both start empty, so no test finds a real adapter. */
let pathDir: string;
let nodeDir: string;

beforeEach(() => {
  pathDir = createTempDir();
  nodeDir = createTempDir();
  vi.stubEnv('PATH', pathDir);
  process.execPath = path.join(nodeDir, 'node');
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.execPath = execPath;
});

function install(dir: string, mode = 0o755): string {
  const file = path.join(dir, 'claude-agent-acp');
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
