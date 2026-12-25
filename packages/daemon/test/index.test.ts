import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { createTempDir, createTempRepo } from './git-repo.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

/** A PATH with git only, to make sure the test never starts a real Harness. */
function gitOnlyPath(): string {
  const bin = createTempDir();
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return bin;
}

it.each(['SIGINT', 'SIGTERM'] as const)('runs under Node type stripping and stops on %s', async (signal) => {
  const home = createTempDir();
  const daemon = spawn(process.execPath, ['--experimental-strip-types', entry], {
    env: { PATH: gitOnlyPath(), HOME: home, RETICLE_PORT: '0', INIT_CWD: createTempRepo() },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  onTestFinished(() => void daemon.kill('SIGKILL'));
  const exited = once(daemon, 'exit');

  const [line] = await once(daemon.stdout, 'data');
  const baseUrl = String(line).match(/http:\S+/)![0];

  const created = await fetch(`${baseUrl}/api/sessions`, { method: 'POST' });
  expect(created.status).toBe(502);
  expect(await created.json()).toEqual({ error: expect.stringContaining('claude-agent-acp') });
  expect(await (await fetch(`${baseUrl}/api/sessions`)).json()).toEqual({ sessions: [] });
  // The worktree root is under HOME, and the failed Session left nothing in it.
  expect(fs.readdirSync(path.join(home, '.reticle', 'worktrees'))).toEqual([]);

  daemon.kill(signal);
  expect(await exited).toEqual([0, null]);
});
