import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirtyWorktreeError, InvalidRepositoryError, WorktreeManager } from '../src/worktree-manager.ts';
import { createTempDir, createTempRepo, createUnbornRepo, git } from './git-repo.ts';

const sessionId = '12345678-aaaa-bbbb-cccc-1234567890ab';

function setup() {
  const repo = createTempRepo();
  // Not created yet, like ~/.reticle/worktrees on first use.
  const worktreeRoot = path.join(createTempDir(), 'nested', 'worktrees');
  return { repo, worktreeRoot, manager: new WorktreeManager(worktreeRoot) };
}

function write(dir: string, file: string, content = 'x'): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
}

afterEach(() => vi.unstubAllEnvs());

describe('createWorktree', () => {
  it('resolves the repository root and names the branch and path after the Session', async () => {
    const { repo, worktreeRoot, manager } = setup();
    write(repo, 'packages/web/index.ts');

    const worktree = await manager.createWorktree({
      sessionId,
      repoPath: path.join(repo, 'packages/web'),
      name: '  Fix: the $(login) Bug! ',
    });

    expect(worktree).toEqual({
      repoPath: repo,
      branch: 'reticle/fix-the-login-bug-12345678',
      worktreePath: path.join(worktreeRoot, 'my-repo-12345678'),
      baseCommit: git(repo, 'rev-parse', 'HEAD'),
    });
    expect(git(worktree.worktreePath, 'branch', '--show-current')).toBe(worktree.branch);
    expect(git(worktree.worktreePath, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it.each([undefined, '', ' !? '])('uses only the Session id in the branch for name %j', async (name) => {
    const { repo, manager } = setup();
    const { branch } = await manager.createWorktree({ sessionId, repoPath: repo, name });
    expect(branch).toBe('reticle/12345678');
  });

  it('does not run git hooks', async () => {
    const { repo, manager } = setup();
    const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
    write(path.dirname(hook), 'post-checkout', '#!/bin/sh\ntouch hook-ran\n');
    fs.chmodSync(hook, 0o755);

    const { worktreePath } = await manager.createWorktree({ sessionId, repoPath: repo });
    expect(fs.existsSync(path.join(worktreePath, 'hook-ran'))).toBe(false);
  });

  it('ignores git location variables inherited from the environment', async () => {
    const { repo, manager } = setup();
    const other = createTempRepo();
    vi.stubEnv('GIT_DIR', path.join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    vi.stubEnv('GIT_INDEX_FILE', path.join(other, '.git', 'index'));

    expect((await manager.createWorktree({ sessionId, repoPath: repo })).repoPath).toBe(repo);
  });

  it('rejects a missing directory, a directory outside git, and a repository without commits', async () => {
    const { manager } = setup();
    for (const repoPath of ['/no/such/dir', createTempDir(), createUnbornRepo()]) {
      await expect(manager.createWorktree({ sessionId, repoPath })).rejects.toThrow(InvalidRepositoryError);
    }
  });

  it('does not blame the repository when git itself cannot run', async () => {
    const { repo, manager } = setup();
    vi.stubEnv('PATH', '');
    const error = await manager.createWorktree({ sessionId, repoPath: repo }).catch((err: unknown) => err);
    expect(error).toMatchObject({ code: 'ENOENT' });
    expect(error).not.toBeInstanceOf(InvalidRepositoryError);
  });
});

describe('getWorktreeDiff', () => {
  /** A worktree of a repository whose first commit has `files`. */
  async function setupDiff(files: Record<string, string> = {}) {
    const { repo, manager } = setup();
    for (const [file, content] of Object.entries(files)) write(repo, file, content);
    git(repo, 'add', '-f', '.');
    git(repo, 'commit', '--allow-empty', '-m', 'files');
    const { worktreePath: dir, baseCommit } = await manager.createWorktree({ sessionId, repoPath: repo });
    return {
      repo,
      dir,
      baseCommit,
      diff: () => manager.getWorktreeDiff(dir, baseCommit),
      changedPaths: () => manager.getChangedPaths(dir, baseCommit),
    };
  }

  it('shows committed, staged, unstaged and untracked changes, and leaves the index alone', async () => {
    const { dir, baseCommit, diff, changedPaths } = await setupDiff({
      'staged.txt': 'a\n',
      'unstaged.txt': 'a\n',
      'deleted.txt': 'a\n',
    });
    write(dir, 'committed.txt', 'new\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'work');
    write(dir, 'staged.txt', 'b\n');
    git(dir, 'add', '.');
    write(dir, 'unstaged.txt', 'b\n');
    write(dir, 'sub/untracked *.txt', 'new\n');
    write(dir, 'empty.txt', '');
    write(dir, 'node_modules/ignored.js', 'new\n');
    fs.rmSync(path.join(dir, 'deleted.txt'));

    const index = git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    const before = fs.readFileSync(index);
    const result = await diff();
    expect(fs.readFileSync(index).equals(before)).toBe(true);

    expect(result).toMatchObject({ baseCommit, withheld: [], stagedDiffers: [] });
    const added = { status: 'added', additions: 1, deletions: 0, hunks: [{ newStart: 1, lines: ['+new'] }] };
    const modified = { status: 'modified', hunks: [{ oldStart: 1, newStart: 1, lines: ['-a', '+b'] }] };
    expect(result.files).toMatchObject([
      { path: 'committed.txt', ...added },
      { path: 'deleted.txt', status: 'deleted', hunks: [{ lines: ['-a'] }] },
      { path: 'empty.txt', status: 'added', additions: 0, hunks: [] },
      { path: 'staged.txt', ...modified },
      { path: 'sub/untracked *.txt', ...added },
      { path: 'unstaged.txt', ...modified },
    ]);
    expect([...(await changedPaths())].sort()).toEqual(result.files.map((file) => file.path));
  });

  it('reads any path and ignores the diff settings of the user', async () => {
    const { repo, dir, diff } = await setupDiff({ 'link.txt': 'x\n', 'gap.txt': 'one\n\nthree\n' });
    for (const [key, value] of [
      ['diff.noprefix', 'true'],
      ['diff.mnemonicPrefix', 'true'],
      ['diff.suppressBlankEmpty', 'true'],
      ['diff.external', 'false'],
      ['diff.context', '0'],
      ['color.diff', 'always'],
    ]) {
      git(repo, 'config', key, value);
    }
    const names = ['b/ b/x', 'tab\t"é"\n\\.txt', ':(top)x'];
    for (const name of names) write(dir, name, 'x\n');
    write(dir, 'gap.txt', 'one\n\n3\n');
    fs.rmSync(path.join(dir, 'link.txt'));
    fs.symlinkSync('gap.txt', path.join(dir, 'link.txt'));

    const { files } = await diff();
    expect(files.map((file) => file.path).sort()).toEqual([...names, 'gap.txt', 'link.txt'].sort());
    for (const name of names) {
      expect(files.find((file) => file.path === name)).toMatchObject({ status: 'added', hunks: [{ lines: ['+x'] }] });
    }
    expect(files.find((file) => file.path === 'gap.txt')!.hunks[0].lines).toEqual([' one', ' ', '-three', '+3']);
    // A file that becomes a symlink is one modified file.
    expect(files.find((file) => file.path === 'link.txt')).toMatchObject({
      status: 'modified',
      hunks: [{ lines: ['-x'] }, { lines: ['+gap.txt', '\\ No newline at end of file'] }],
    });
  });

  it('names .env files and nested repositories, but never shows their contents', async () => {
    const { dir, diff, changedPaths } = await setupDiff({ '.env': 'old\n', 'staged/.env.example': 'old\n' });
    const secret = 'TOP_SECRET\n';
    const envFiles = ['.env', '.envrc', 'a/.ENV', 'a/.envs/key', 'staged/.env.example'];
    for (const file of envFiles) write(dir, file, secret);
    git(dir, 'add', '-f', 'staged');
    write(dir, 'nested/secret.txt', secret);
    git(path.join(dir, 'nested'), 'init');
    write(dir, 'environment.txt', 'shown\n');

    const result = await diff();
    expect(result.withheld).toEqual([...envFiles, 'nested/'].sort());
    expect(result.files.map((file) => file.path)).toEqual(['environment.txt']);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(await changedPaths()).toEqual(new Set([...envFiles, 'nested/', 'environment.txt']));
  });

  it('reports files whose staged version is not what is on disk', async () => {
    const { dir, diff } = await setupDiff({
      'reverted.txt': 'a\n',
      'edited.txt': 'a\n',
      'untracked-again.txt': 'a\n',
      'staged.txt': 'a\n',
      'removed.txt': 'a\n',
    });
    for (const file of ['reverted.txt', 'edited.txt', 'staged.txt']) write(dir, file, 'b\n');
    git(dir, 'add', '.');
    git(dir, 'rm', '--cached', 'untracked-again.txt');
    git(dir, 'rm', 'removed.txt');
    write(dir, 'reverted.txt', 'a\n');
    write(dir, 'edited.txt', 'c\n');

    const { files, stagedDiffers } = await diff();
    expect(stagedDiffers).toEqual(['edited.txt', 'reverted.txt', 'untracked-again.txt']);
    expect(files.map((file) => file.path)).toEqual(['edited.txt', 'removed.txt', 'staged.txt']);
  });

  it('marks binary files and files above 1 MB', async () => {
    const { dir, diff } = await setupDiff();
    write(dir, 'image.bin', 'a\0b');
    write(dir, 'large.txt', 'x\n'.repeat(600_000));
    const binary = { status: 'added', binary: true, additions: 0, deletions: 0, hunks: [] };
    expect((await diff()).files).toEqual([
      { path: 'image.bin', ...binary },
      { path: 'large.txt', ...binary },
    ]);
  });

  it('stops at 2 MB of patch and still lists every file', async () => {
    const { dir, diff } = await setupDiff();
    // 45 MB in total: more than the daemon reads from git at all.
    const content = `${'x'.repeat(99)}\n`.repeat(9_000);
    const names = Array.from({ length: 50 }, (_, i) => `file-${String(i).padStart(2, '0')}.txt`);
    for (const name of names) write(dir, name, content);

    const { files } = await diff();
    expect(files.map((file) => file.path)).toEqual(names);
    expect(files.every((file) => file.additions === 9_000)).toBe(true);
    const shown = files.filter((file) => !file.omitted);
    expect(shown).toEqual(files.slice(0, 2));
    expect(shown.every((file) => file.hunks[0].lines.length === 9_000)).toBe(true);
    expect(files.slice(2).every((file) => file.hunks.length === 0)).toBe(true);
  });

  it('removes its temporary files, also when git fails', async () => {
    const { dir, diff } = await setupDiff();
    const temp = createTempDir();
    vi.stubEnv('TMPDIR', temp);
    await diff();
    fs.rmSync(path.join(dir, '.git'));
    await expect(diff()).rejects.toThrow();
    expect(fs.readdirSync(temp)).toEqual([]);
  });
});

describe('removeWorktree', () => {
  async function setupWorktree() {
    const { repo, manager } = setup();
    const worktree = await manager.createWorktree({ sessionId, repoPath: repo });
    const branches = () => git(repo, 'branch', '--list', 'reticle/*', '--format=%(refname:short)');
    return { repo, manager, worktree, branches };
  }

  it('removes a clean worktree and its merged branch, ignored build output included', async () => {
    const { repo, manager, worktree, branches } = await setupWorktree();
    write(worktree.worktreePath, 'node_modules/pkg/index.js');

    await manager.removeWorktree(worktree);
    expect(fs.existsSync(worktree.worktreePath)).toBe(false);
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(branches()).toBe('');
  });

  it.each([
    ['a modified file', 'README.md'],
    ['an untracked file', 'new.txt'],
    ['an ignored .env', '.env'],
    ['an ignored .env.local alone in a new directory', 'packages/web/.env.local'],
    ['an ignored .env under a path that git quotes', 'café "x"/.env'],  ])('refuses to remove a worktree with %s until forced', async (_, file) => {
    const { manager, worktree, branches } = await setupWorktree();
    write(worktree.worktreePath, file);

    await expect(manager.removeWorktree(worktree)).rejects.toThrow(DirtyWorktreeError);
    expect(fs.existsSync(path.join(worktree.worktreePath, file))).toBe(true);
    expect(branches()).toBe(worktree.branch);

    await manager.removeWorktree({ ...worktree, force: true });
    expect(fs.existsSync(worktree.worktreePath)).toBe(false);
    expect(branches()).toBe('');
  });

  it('keeps a branch with unmerged commits, even when forced', async () => {
    const { manager, worktree, branches } = await setupWorktree();
    write(worktree.worktreePath, 'work.txt');
    git(worktree.worktreePath, 'add', '.');
    git(worktree.worktreePath, 'commit', '-m', 'work');

    await manager.removeWorktree({ ...worktree, force: true });
    expect(fs.existsSync(worktree.worktreePath)).toBe(false);
    expect(branches()).toBe(worktree.branch);
  });

  it('cleans up after a worktree that was already deleted or already removed with git', async () => {
    const deleted = await setupWorktree();
    fs.rmSync(deleted.worktree.worktreePath, { recursive: true });
    await deleted.manager.removeWorktree(deleted.worktree);
    expect(git(deleted.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(deleted.branches()).toBe('');

    const removed = await setupWorktree();
    git(removed.repo, 'worktree', 'remove', removed.worktree.worktreePath);
    await removed.manager.removeWorktree(removed.worktree);
    expect(removed.branches()).toBe('');
  });
});
