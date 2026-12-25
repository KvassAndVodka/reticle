import { afterEach, expect, it, vi } from 'vitest';
import { AcpClient } from '../src/acp-client.ts';

const nodeScript = (script: string) => ({ command: 'node', args: ['-e', script] });

afterEach(() => vi.unstubAllEnvs());

it('kills a Harness that never answers initialize', async () => {
  const client = new AcpClient(nodeScript('setInterval(() => {}, 1000)'), { startupTimeoutMs: 100 });
  await expect(client.start()).rejects.toThrow('did not initialize within 100ms');
  await client.close();
});

it('kills a Harness that initializes but never answers session/new', async () => {
  const client = new AcpClient(
    nodeScript(`setInterval(() => {}, 1000);
    process.stdin.once('data', (line) => console.log(JSON.stringify({
      jsonrpc: '2.0', id: JSON.parse(line).id, result: { protocolVersion: 1, agentCapabilities: {} },
    })))`),
    { startupTimeoutMs: 1000 },
  );
  await client.start();
  const pid = client['child']!.pid!;
  expect(process.kill(pid, 0)).toBe(true);

  await expect(client.newSession('/tmp')).rejects.toThrow('did not create a session within 1000ms');
  expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});

it('kills a Harness that never answers session/load', async () => {
  const client = new AcpClient(
    nodeScript(`setInterval(() => {}, 1000);
    process.stdin.once('data', (line) => console.log(JSON.stringify({
      jsonrpc: '2.0', id: JSON.parse(line).id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    })))`),
    { loadTimeoutMs: 100 },
  );
  expect(client.supportsLoadSession).toBe(false);
  await client.start();
  expect(client.supportsLoadSession).toBe(true);
  const pid = client['child']!.pid!;
  await expect(client.loadSession('old', '/tmp')).rejects.toThrow('did not load the session within 100ms');
  expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});

it('rejects a Harness that speaks another protocol version', async () => {
  const client = new AcpClient(
    nodeScript(`process.stdin.once('data', (line) => console.log(JSON.stringify({
      jsonrpc: '2.0', id: JSON.parse(line).id, result: { protocolVersion: 2, agentCapabilities: {} },
    })))`),
  );
  await expect(client.start()).rejects.toThrow('protocol version 2');
});

it('runs the Harness process in the configured cwd', async () => {
  const client = new AcpClient({
    ...nodeScript("console.error('cwd=' + process.cwd()); process.exitCode = 1"),
    cwd: '/',
  });
  await expect(client.start()).rejects.toThrow(/cwd=\/$/);
});

it('reports exit code and stderr on startup failure, and hides RETICLE_TOKEN from the Harness', async () => {
  vi.stubEnv('RETICLE_TOKEN', 'secret-token');
  const client = new AcpClient(
    nodeScript("console.error('token=' + process.env.RETICLE_TOKEN); process.exitCode = 1"),
  );
  await expect(client.start()).rejects.toThrow('Harness exited with code 1: token=undefined');
});
