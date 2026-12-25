import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseDiff } from './diff-parser.ts';
import type { SessionDiff } from './types.ts';

const execFileAsync = promisify(execFile);

const MAX_SLUG_CHARS = 50;
const MAX_PATCH_LENGTH = 2 * 1024 * 1024;
/** Enough for the patch and a numstat list of several hundred thousand files. */
const MAX_DIFF_OUTPUT = 32 * 1024 * 1024;

/** Hooks off: Reticle's own git commands must not install dependencies or run scripts. */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'];
/** Must agree with isEnvFile(). */
const ENV_GLOBS = ['**/.env*', '**/.env*/**'];
const ONLY_ENV = ENV_GLOBS.map((glob) => `:(top,icase,glob)${glob}`);
const EXCEPT_ENV = [':(top)', ...ENV_GLOBS.map((glob) => `:(top,exclude,icase,glob)${glob}`)];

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
  /** The commit the branch started from. */
  baseCommit: string;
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

async function git(
  dir: string,
  args: string[],
  { env: overrides, maxBuffer = Infinity }: { env?: Record<string, string>; maxBuffer?: number } = {},
): Promise<string> {
  // Optional locks could make a `git` command that the Harness runs at the same moment fail.
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  // Set when the daemon starts from a git hook; they would override -C.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  Object.assign(env, overrides);
  const { stdout } = await execFileAsync('git', ['-C', dir, ...args], { env, maxBuffer });
  return stdout;
}

const splitNul = (output: string): string[] => output.split('\0').filter(Boolean);

/** `git rev-parse`, but a non-zero exit becomes an InvalidRepositoryError. */
async function revParse(dir: string, args: string[], failure: string): Promise<string> {
  try {
    return (await git(dir, ['rev-parse', ...args])).replace(/\n$/, '');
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

/** True for `.env`, `.env.local`, `.envrc` and the like, and for everything in such a directory. */
function isEnvFile(filePath: string): boolean {
  return /(^|\/)\.env/i.test(filePath);
}

/** Untracked paths that are not ignored. A nested repository is one entry that ends in `/`. */
async function listUntracked(worktreePath: string): Promise<string[]> {
  return splitNul(await git(worktreePath, ['ls-files', '-z', '--others', '--exclude-standard']));
}

/** Tracked paths that differ between `baseCommit` and the files on disk. */
async function listChanged(worktreePath: string, baseCommit: string, pathspecs: string[] = []): Promise<string[]> {
  return splitNul(
    await git(worktreePath, ['diff', '--name-only', '-z', '--no-renames', baseCommit, '--', ...pathspecs]),
  );
}

/** Paths with both staged and unstaged changes: a commit now would not record what is on disk. */
async function listStagedDiffers(worktreePath: string, untracked: string[]): Promise<string[]> {
  const status = await git(worktreePath, [
    ...['status', '--porcelain', '-z', '--no-renames', '--untracked-files=no'],
  ]);
  const onDisk = new Set(untracked);
  return splitNul(status)
    .filter((entry) => {
      const [staged, unstaged] = entry;
      // After `git rm --cached`, the file on disk is untracked instead of changed.
      return staged !== ' ' && (unstaged !== ' ' || (staged === 'D' && onDisk.has(entry.slice(3))));
    })
    .map((entry) => entry.slice(3))
    .sort();
}

/** Creates and removes the git worktree and branch that isolate each Session. */
export class WorktreeManager {
  private readonly worktreeRoot: string;

  constructor(worktreeRoot: string) {
    this.worktreeRoot = worktreeRoot;
  }

  async createWorktree({ sessionId, repoPath, name = '' }: CreateWorktreeInput): Promise<Worktree> {
    const repoRoot = await revParse(repoPath, ['--show-toplevel'], 'Not a git repository');
    const baseCommit = await revParse(repoRoot, ['--verify', 'HEAD^{commit}'], 'Repository has no commits');

    const id8 = sessionId.slice(0, 8);
    const repoSlug = slugify(path.basename(repoRoot)) || 'repo';
    const nameSlug = slugify(name);
    const branch = nameSlug ? `reticle/${nameSlug}-${id8}` : `reticle/${id8}`;
    const worktreePath = path.join(this.worktreeRoot, `${repoSlug}-${id8}`);

    await mkdir(this.worktreeRoot, { recursive: true });
    // --no-track: parallel creates must not contend for the .git/config lock.
    await git(repoRoot, [
      ...NO_HOOKS,
      ...['worktree', 'add', '--no-track', '-b', branch, worktreePath, baseCommit],
    ]);
    return { repoPath: repoRoot, branch, worktreePath, baseCommit };
  }

  /** All changes since `baseCommit`: committed, staged, unstaged and untracked, as on disk now. */
  async getWorktreeDiff(
    worktreePath: string,
    baseCommit: string,
  ): Promise<Omit<SessionDiff, 'conflicts' | 'unchecked'>> {
    const untracked = await listUntracked(worktreePath);
    // git reports a name that is not valid UTF-8, but Node cannot pass it back.
    const canShow = (file: string) => !file.endsWith('/') && !isEnvFile(file) && !file.includes('\uFFFD');
    const [changedEnvFiles, stagedDiffers, output] = await Promise.all([
      listChanged(worktreePath, baseCommit, ONLY_ENV),
      listStagedDiffers(worktreePath, untracked),
      this.readPatch(worktreePath, baseCommit, untracked.filter(canShow)),
    ]);
    const withheld = new Set([...changedEnvFiles, ...untracked.filter((file) => !canShow(file))]);
    return {
      baseCommit,
      files: parseDiff(output, MAX_PATCH_LENGTH),
      withheld: [...withheld].sort(),
      stagedDiffers,
    };
  }

  /** Every path changed since `baseCommit`, without contents. Cheaper than getWorktreeDiff(). */
  async getChangedPaths(worktreePath: string, baseCommit: string): Promise<Set<string>> {
    const lists = await Promise.all([listChanged(worktreePath, baseCommit), listUntracked(worktreePath)]);
    return new Set(lists.flat());
  }

  /** `git diff` output that includes `untracked`. Works on a copy of the index, never the real one. */
  private async readPatch(worktreePath: string, baseCommit: string, untracked: string[]): Promise<string> {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'reticle-diff-'));
    try {
      const env = { GIT_INDEX_FILE: path.join(tempDir, 'index') };
      const index = await git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
      await copyFile(index.replace(/\n$/, ''), env.GIT_INDEX_FILE);

      if (untracked.length > 0) {
        const list = path.join(tempDir, 'untracked');
        await writeFile(list, untracked.join('\0'));
        await git(
          worktreePath,
          [
            ...[...NO_HOOKS, '--literal-pathspecs', 'add', '-N'],
            ...[`--pathspec-from-file=${list}`, '--pathspec-file-nul'],
          ],
          { env },
        );
      }

      return await git(
        worktreePath,
        [
          ...['-c', 'core.quotePath=false', '-c', 'core.bigFileThreshold=1m'],
          ...['diff', '--numstat', '-p', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'],
          // The user's diff.submodule setting could print the contents of a submodule.
          ...['--submodule=short', '-U3', '--src-prefix=a/', '--dst-prefix=b/'],
          ...[baseCommit, '--', ...EXCEPT_ENV],
        ],
        { env, maxBuffer: MAX_DIFF_OUTPUT },
      ).catch((err: { code?: unknown; stdout?: string }) => {
        // git prints the whole file list first, so what it printed so far is enough.
        const { code, stdout = '' } = err;
        const listEnd = stdout.indexOf('\n\n');
        const isEnough = listEnd !== -1 && stdout.length - listEnd > MAX_PATCH_LENGTH + 2;
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && isEnough) return stdout;
        throw err;
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  /** Throw DirtyWorktreeError if removing the worktree would lose work. */
  async assertClean(worktreePath: string): Promise<void> {
    if (!existsSync(worktreePath)) return;
    // -z keeps unusual filenames unquoted. `matching` lists an ignored .env by its own path even
    // when it is the only file in a new directory; the default mode shows only the directory.
    const status = await git(worktreePath, [
      ...['status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=normal'],
    ]);
    const entries = splitNul(status);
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
  }: Omit<Worktree, 'baseCommit'> & { force?: boolean }): Promise<void> {
    if (existsSync(worktreePath)) {
      if (!force) await this.assertClean(worktreePath);
      await git(repoPath, ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath]);
    } else {
      await git(repoPath, ['worktree', 'prune']);
    }
    // -d, never -D: git refuses to delete a branch with unmerged commits, and that is fine.
    await git(repoPath, ['branch', '-d', branch]).catch(() => {});
  }
}
