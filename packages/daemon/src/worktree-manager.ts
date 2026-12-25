import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_SLUG_CHARS = 50;

export interface CreateWorktreeInput {
  sessionId: string;
  repoPath: string;
  name?: string;
}

export interface Worktree {
  /** Root of the checkout the worktree was created from. */
  repoPath: string;
  branch: string;
  worktreePath: string;
}

/** The path is not in a git repository, or the repository has no commit to branch from. */
export class InvalidRepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRepositoryError';
  }
}

/** Removing the worktree would lose work: uncommitted changes, or ignored `.env*` files. */
export class DirtyWorktreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DirtyWorktreeError';
  }
}

async function git(dir: string, ...args: string[]): Promise<string> {
  // Optional locks could make a `git` command that the Harness runs at the same moment fail.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  // Set when the daemon starts from a git hook; they would override -C.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  const { stdout } = await execFileAsync('git', ['-C', dir, ...args], { env, maxBuffer: Infinity });
  return stdout;
}

/** `git rev-parse`, but a non-zero exit becomes an InvalidRepositoryError. */
async function revParse(dir: string, args: string[], failure: string): Promise<string> {
  try {
    return (await git(dir, 'rev-parse', ...args)).replace(/\n$/, '');
  } catch (err) {
    const { code, stderr } = err as { code?: unknown; stderr?: string };
    // A string code, such as ENOENT, means that git itself could not run.
    if (typeof code !== 'number') throw err;
    throw new InvalidRepositoryError(`${failure}: ${dir} (${stderr?.trim()})`);
  }
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_SLUG_CHARS)
    .replace(/^-|-$/g, '');
}

function isEnvFile(filePath: string): boolean {
  const name = path.basename(filePath);
  return name === '.env' || name.startsWith('.env.');
}

/** Creates and removes the git worktree and branch that isolate each Session. */
export class WorktreeManager {
  private readonly worktreeRoot: string;

  constructor(worktreeRoot: string) {
    this.worktreeRoot = worktreeRoot;
  }

  async createWorktree({ sessionId, repoPath, name = '' }: CreateWorktreeInput): Promise<Worktree> {
    const repoRoot = await revParse(repoPath, ['--show-toplevel'], 'Not a git repository');
    await revParse(repoRoot, ['--verify', 'HEAD^{commit}'], 'Repository has no commits');

    const id8 = sessionId.slice(0, 8);
    const repoSlug = slugify(path.basename(repoRoot)) || 'repo';
    const nameSlug = slugify(name);
    const branch = nameSlug ? `reticle/${nameSlug}-${id8}` : `reticle/${id8}`;
    const worktreePath = path.join(this.worktreeRoot, `${repoSlug}-${id8}`);

    await mkdir(this.worktreeRoot, { recursive: true });
    // Hooks off: a post-checkout hook must not install dependencies in every worktree.
    // --no-track: parallel creates must not contend for the .git/config lock.
    await git(
      repoRoot,
      ...['-c', 'core.hooksPath=/dev/null'],
      ...['worktree', 'add', '--no-track', '-b', branch, worktreePath, 'HEAD'],
    );
    return { repoPath: repoRoot, branch, worktreePath };
  }

  /** Throw DirtyWorktreeError if removing the worktree would lose work. */
  async assertClean(worktreePath: string): Promise<void> {
    if (!existsSync(worktreePath)) return;
    // -z keeps unusual filenames unquoted. `matching` lists an ignored .env by its own path even
    // when it is the only file in a new directory; the default mode shows only the directory.
    const status = await git(
      worktreePath,
      ...['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=normal'],
    );
    const entries = status.split('\0').filter(Boolean);
    if (entries.some((entry) => !entry.startsWith('!! '))) {
      throw new DirtyWorktreeError(`Worktree has uncommitted changes: ${worktreePath}`);
    }
    if (entries.some((entry) => isEnvFile(entry.slice(3)))) {
      throw new DirtyWorktreeError(`Worktree has ignored .env files: ${worktreePath}`);
    }
  }

  /** Remove the worktree, then its branch if that is merged. Unmerged commits always survive. */
  async removeWorktree({
    repoPath,
    branch,
    worktreePath,
    force = false,
  }: Worktree & { force?: boolean }): Promise<void> {
    if (existsSync(worktreePath)) {
      if (!force) await this.assertClean(worktreePath);
      await git(repoPath, 'worktree', 'remove', ...(force ? ['--force'] : []), worktreePath);
    } else {
      await git(repoPath, 'worktree', 'prune');
    }
    // -d, never -D: git refuses to delete a branch with unmerged commits, and that is fine.
    await git(repoPath, 'branch', '-d', branch).catch(() => {});
  }
}
