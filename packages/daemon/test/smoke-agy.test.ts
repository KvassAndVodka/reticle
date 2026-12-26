import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createTempDir } from './git-repo.ts';

const script = fileURLToPath(new URL('../scripts/smoke-agy.ts', import.meta.url));

it.each([
  ['in CI', { CI: '1' }, 'does not run in CI'],
  ['without a terminal', {}, 'needs a terminal'],
])('refuses to run %s, before it creates a file or starts agy', (_, env, reason) => {
  const bin = createTempDir();
  const temp = createTempDir();
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\n: > "${temp}/agy-started"\n`, { mode: 0o755 });
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--experimental-strip-types', script], {
    env: { PATH: bin, HOME: temp, TMPDIR: temp, ...env },
    // A pipe, so never a terminal.
    input: 'a prompt\n',
    encoding: 'utf8',
  });
  expect([status, stdout]).toEqual([1, '']);
  expect(stderr).toContain(reason);
  expect(fs.readdirSync(temp)).toEqual([]);
});
