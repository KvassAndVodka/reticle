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
    ['an ignored .env under a path that git quotes', 'café "x"/.env'],
  ])('refuses to remove a worktree with %s until forced', async (_, file) => {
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
