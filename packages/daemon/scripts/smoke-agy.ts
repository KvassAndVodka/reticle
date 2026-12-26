/**
 * Drives Reticle against the real agy by hand: `npm run smoke:agy`. It uses your own sign-in, and
 * only sends the lines that you type, exactly as you type them.
 *
 * All of Reticle's data goes to a temporary folder. agy itself still saves the conversation in its
 * own config folder, as for any other session.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createHarnessRegistry } from '../src/harnesses.ts';
import { SessionManager } from '../src/session-state.ts';
import { SessionStore } from '../src/store.ts';
import type { Checkpoint, DaemonEvent } from '../src/types.ts';
import { WorktreeManager } from '../src/worktree-manager.ts';

const cleanups: Array<() => unknown> = [];
let cleaning: Promise<void> | undefined;
/** Runs once, also when a signal arrives while the script already ends. */
function cleanUp(): Promise<void> {
  cleaning ??= (async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  })();
  return cleaning;
}

const info = (message: string) => console.log(`\n[${message}]`);

function printCheckpoint(checkpoint: Checkpoint): void {
  if (checkpoint.kind === 'plan') {
    info(checkpoint.turnEnded ? 'Plan, after the end of the turn' : 'Plan');
    console.log(checkpoint.plan);
    info('approve | revise <text> | quit');
  } else {
    const { title, toolKind, rawInput, locations } = checkpoint;
    info('Permission request');
    console.log(JSON.stringify({ title, toolKind, rawInput, locations }, null, 2));
    info('approve | reject | quit');
  }
}

function createEventPrinter(): (event: DaemonEvent) => void {
  let lastStatus = '';
  let lastCheckpointId: string | undefined;
  return (event) => {
    if (event.type === 'session:chunk') process.stdout.write(event.text);
    if (event.type === 'session:error') info(`Error: ${event.message}`);
    if (event.type !== 'session:status') return;
    const { status, planMode, checkpoint } = event.session;
    const line = `${status}${planMode ? ', plan mode' : ''}`;
    if (line !== lastStatus) info(line);
    lastStatus = line;
    if (checkpoint && checkpoint.id !== lastCheckpointId) printCheckpoint(checkpoint);
    lastCheckpointId = checkpoint?.id;
  };
}

function handleLine(manager: SessionManager, id: string, line: string): void {
  const { status, checkpoint } = manager.listSessions().find((session) => session.id === id)!;
  if (!checkpoint) {
    if (status !== 'idle') info(`Not sent: the Session is ${status}`);
    else if (line.trim()) manager.sendPrompt(id, line);
    return;
  }
  const checkpointId = checkpoint.id;
  const command = line.trim();
  const feedback = line.match(/^\s*revise (.*\S.*)$/)?.[1];
  if (command === 'approve' || command === 'reject') {
    manager.resolveCheckpoint(id, { checkpointId, decision: command });
  } else if (feedback !== undefined) {
    manager.resolveCheckpoint(id, { checkpointId, decision: 'revise', feedback });
  } else {
    info('Not sent: decide the Checkpoint first');
  }
}

async function main(): Promise<void> {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    process.once(signal, () => void cleanUp().finally(() => process.exit(code)));
  }
  try {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reticle-smoke-agy-')));
    // Retries: git can still write a worktree when a signal arrives.
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

    const repoPath = path.join(root, 'repo');
    fs.mkdirSync(repoPath);
    const git = (...args: string[]) => execFileSync('git', ['-C', repoPath, ...args], { stdio: 'pipe' });
    git('init', '--initial-branch=main');
    const identity = ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.com', '-c', 'commit.gpgsign=false'];
    git(...identity, 'commit', '--allow-empty', '-m', 'initial');

    const store = new SessionStore(path.join(root, 'reticle.db'));
    const manager = new SessionManager(new WorktreeManager(path.join(root, 'worktrees')), store, {
      harnesses: createHarnessRegistry(store),
    });
    cleanups.push(() => manager.closeAll());
    manager.onEvent(createEventPrinter());

    const { id, worktreePath } = await manager.createSession({ harness: 'agy', repoPath });
    info(`Worktree: ${worktreePath}`);
    info('Each line that you type is a prompt. "quit" ends this script and deletes the worktree');

    // Ctrl+C and Ctrl+D close it, and that ends the loop.
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    cleanups.push(() => rl.close());
    for await (const line of rl) {
      if (line.trim() === 'quit') break;
      try {
        handleLine(manager, id, line);
      } catch (err) {
        info((err as Error).message);
      }
    }
  } finally {
    await cleanUp();
  }
}

// Before anything else: a real account must only get prompts from a person.
if (process.env.CI || !process.stdin.isTTY) {
  console.error(
    process.env.CI
      ? 'smoke:agy does not run in CI: it uses a real agy account.'
      : 'smoke:agy needs a terminal: only a person can type its prompts.',
  );
  process.exitCode = 1;
} else {
  await main().catch((err) => {
    console.error(`FAIL ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
