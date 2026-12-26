import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionStore } from './store.ts';
import type { ClaudeAuthMode, HarnessInfo, HarnessSpawnConfig } from './types.ts';

export interface Harness {
  id: string;
  name: string;
  /** The command that installs it. */
  installHint?: string;
  isAvailable(): boolean;
  /** Called for every start, so that new settings apply at once. Throws when it is not installed. */
  spawn(): HarnessSpawnConfig;
  getAuthInfo?(): NonNullable<HarnessInfo['auth']>;
  setAuthMode?(mode: ClaudeAuthMode): void;
}

/** By id. The first one is the default. */
export type HarnessRegistry = Map<string, Harness>;

const AUTH_MODE_SETTING = 'claudeAuthMode';
const CLAUDE_INSTALL = 'npm install -g @agentclientprotocol/claude-agent-acp@0.119.2';
const SUBSCRIPTION_HELP =
  'Claude Code is not signed in. Run `claude` in a terminal, sign in, then send your prompt again.';
const API_KEY_HELP =
  'Claude Code API-key mode requires ANTHROPIC_API_KEY (or another non-subscription credential). ' +
  'Set ANTHROPIC_API_KEY in the daemon environment or switch back to Subscription mode.';
const AGY_INSTALL = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
const AGY_HELP = 'agy is not signed in. Run `agy` in a terminal, sign in, then send your prompt again.';

/** Where `npm install -g` puts commands for the Node that runs the daemon. fnm can leave it off PATH. */
const nodeBinDir = () => path.dirname(process.execPath);

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function findExecutable(name: string): string | undefined {
  return (
    [
      ...(process.env.PATH ?? '').split(path.delimiter),
      nodeBinDir(),
      // Where agy's installer puts it. A daemon that the desktop starts can lack this PATH entry.
      path.join(os.homedir(), '.local', 'bin'),
    ]
      // A relative entry could point into a repository.
      .filter((dir) => path.isAbsolute(dir))
      .map((dir) => path.join(dir, name))
      .find(isExecutable)
  );
}

/** Claude Code through its ACP adapter. Only the auth mode is stored, never a credential. */
function createClaudeCode(store: Pick<SessionStore, 'getSetting' | 'setSetting'>): Harness {
  const findAdapter = () => findExecutable('claude-agent-acp');
  const getMode = (): ClaudeAuthMode =>
    store.getSetting(AUTH_MODE_SETTING) === 'api-key' ? 'api-key' : 'subscription';
  return {
    id: 'claude-code',
    name: 'Claude Code',
    installHint: CLAUDE_INSTALL,
    isAvailable: () => findAdapter() !== undefined,
    spawn() {
      const command = findAdapter();
      if (!command) throw new Error(`Claude Code is not installed for Reticle. Run: ${CLAUDE_INSTALL}`);
      // The adapter starts with `#!/usr/bin/env node`, and that Node can be off PATH too.
      const env = { PATH: [process.env.PATH, nodeBinDir()].filter(Boolean).join(path.delimiter) };
      return getMode() === 'api-key'
        ? {
            command,
            args: ['--hide-claude-auth'],
            env,
            unsetEnv: ['CLAUDE_CODE_OAUTH_TOKEN'],
            authHelp: API_KEY_HELP,
          }
        : // With the key, Claude Code would bill the API instead of the subscription.
          { command, env, unsetEnv: ['ANTHROPIC_API_KEY'], authHelp: SUBSCRIPTION_HELP };
    },
    getAuthInfo: () => ({ mode: getMode(), hasApiKeyEnv: Boolean(process.env.ANTHROPIC_API_KEY) }),
    setAuthMode: (mode) => store.setSetting(AUTH_MODE_SETTING, mode),
  };
}

/** agy speaks ACP itself, and keeps its own sign-in. */
function createAgy(): Harness {
  const findAgy = () => findExecutable('agy');
  return {
    id: 'agy',
    name: 'agy',
    installHint: AGY_INSTALL,
    isAvailable: () => findAgy() !== undefined,
    spawn() {
      const command = findAgy();
      if (!command) throw new Error(`agy is not installed. Run: ${AGY_INSTALL}`);
      return { command, args: ['acp'], authHelp: AGY_HELP };
    },
  };
}

export function createHarnessRegistry(store: Pick<SessionStore, 'getSetting' | 'setSetting'>): HarnessRegistry {
  return new Map([createClaudeCode(store), createAgy()].map((harness) => [harness.id, harness]));
}

export function describeHarness(harness: Harness): HarnessInfo {
  const available = harness.isAvailable();
  return {
    id: harness.id,
    name: harness.name,
    available,
    installHint: available ? undefined : harness.installHint,
    auth: harness.getAuthInfo?.(),
  };
}
