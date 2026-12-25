import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onTestFinished } from 'vitest';

/** Run git in `dir`, never in a repository that the environment points to. */
export function git(dir: string, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: 'pipe' }).trim();
}

/** An empty directory that is removed when the current test finishes. */
export function createTempDir(): string {
  // git prints resolved paths, and the temp directory can be a symlink.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reticle-test-')));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A repository without commits. */
export function createUnbornRepo(): string {
  const repo = path.join(createTempDir(), 'My Repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '--initial-branch=main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  return repo;
}

/** A repository with one commit that ignores `node_modules/` and `.env*`. */
export function createTempRepo(): string {
  const repo = createUnbornRepo();
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.env\n.env.*\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'original\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'initial');
  return repo;
}
