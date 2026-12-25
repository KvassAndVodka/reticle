import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));

it.each(['SIGINT', 'SIGTERM'] as const)('runs under Node type stripping and stops on %s', async (signal) => {
  const daemon = spawn(process.execPath, ['--experimental-strip-types', entry], {
    // An empty PATH makes sure the test never starts a real Harness.
    env: { PATH: '', RETICLE_PORT: '0', INIT_CWD: '/tmp' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  onTestFinished(() => void daemon.kill('SIGKILL'));
  const exited = once(daemon, 'exit');

  const [line] = await once(daemon.stdout, 'data');
  const baseUrl = String(line).match(/http:\S+/)![0];

  expect((await fetch(`${baseUrl}/api/sessions`, { method: 'POST' })).status).toBe(502);
  const list = await (await fetch(`${baseUrl}/api/sessions`)).json();
  expect(list).toMatchObject({ sessions: [{ harness: 'claude-code', cwd: '/tmp', status: 'errored' }] });

  daemon.kill(signal);
  expect(await exited).toEqual([0, null]);
});
