import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createTempDir } from './git-repo.ts';

const script = fileURLToPath(new URL('../scripts/smoke-claude.ts', import.meta.url));
const fakeHarness = fileURLToPath(new URL('fixtures/fake-acp-harness.mjs', import.meta.url));

/** Run the script with the fake Harness as Claude's adapter, so that no test uses a real account. */
function runSignedOut(flags: string, env: Record<string, string> = {}) {
  const bin = createTempDir();
  const temp = createTempDir();
  fs.writeFileSync(
    path.join(bin, 'claude-agent-acp'),
    `#!/bin/sh\nexec "${process.execPath}" "${fakeHarness}" ${flags} "$@"\n`,
    { mode: 0o755 },
  );
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--experimental-strip-types', script, '--signed-out'],
    { env: { PATH: bin, HOME: temp, TMPDIR: temp, ...env }, encoding: 'utf8' },
  );
  return { status, stdout, stderr, left: fs.readdirSync(temp) };
}

it('refuses to run in CI', () => {
  const { status, stdout, stderr } = runSignedOut('--signed-out', { CI: 'true' });
  expect([status, stdout]).toEqual([1, '']);
  expect(stderr).toContain('does not run in CI');
});

it('checks both auth modes without a sign-in, and leaves nothing behind', () => {
  const { status, stdout, left } = runSignedOut('--signed-out');
  expect(status).toBe(0);
  expect(stdout).toContain('subscription: session/prompt is refused with: Claude Code is not signed in');
  expect(stdout).toContain('api-key: session/new is refused with: Claude Code API-key mode requires');
  expect(stdout).not.toContain('person@example.com');
  expect(left).toEqual([]);
});

it('fails before it prompts when the adapter still finds a credential', () => {
  const { status, stderr, left } = runSignedOut('');
  expect(status).toBe(1);
  expect(stderr).toContain('auth/status failed: the adapter still found a credential');
  expect(left).toEqual([]);
});
