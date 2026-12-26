import { fileURLToPath } from 'node:url';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { AcpClient, type PermissionRequest } from '../src/acp-client.ts';
import type { HarnessSpawnConfig } from '../src/types.ts';
import { createTempDir } from './git-repo.ts';

const nodeScript = (script: string) => ({ command: 'node', args: ['-e', script] });
const fakeHarness = fileURLToPath(new URL('fixtures/fake-acp-harness.mjs', import.meta.url));

afterEach(() => vi.unstubAllEnvs());

/** A started client of the fake Harness. */
async function startFake(flags: string[] = [], config: Partial<HarnessSpawnConfig> = {}): Promise<AcpClient> {
  const client = new AcpClient({ command: 'node', args: [fakeHarness, ...flags], ...config });
  onTestFinished(() => client.close());
  await client.start();
  return client;
}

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

it('reports exit code and stderr on startup failure, and hides variables from the Harness', async () => {
  const names = ['RETICLE_TOKEN', 'RETICLE_EXIT_ON_STDIN_CLOSE', 'UNSET_A', 'UNSET_B', 'KEPT'];
  for (const name of names) vi.stubEnv(name, 'value');
  const client = new AcpClient({
    ...nodeScript(
      `console.error('env=' + ${JSON.stringify(names)}.filter((name) => name in process.env)); process.exitCode = 1`,
    ),
    env: { UNSET_B: 'also from the config' },
    unsetEnv: ['UNSET_A', 'UNSET_B'],
  });
  await expect(client.start()).rejects.toThrow(/^Harness exited with code 1: env=KEPT$/);
});

it('reports the sign-in state, and "unknown" when the Harness does not support that', async () => {
  expect(await (await startFake()).checkAuthStatus()).toBe('authenticated');
  expect(await (await startFake(['--signed-out'])).checkAuthStatus()).toBe('unauthenticated');
  expect(await (await startFake(['--no-auth-status'])).checkAuthStatus()).toBe('unknown');
  // A Harness that died is not one that cannot tell.
  const dead = await startFake();
  dead['child']!.kill('SIGKILL');
  await expect(dead.checkAuthStatus()).rejects.toThrow('killed by SIGKILL');
});

it('replaces only "Authentication required" with the help of the Harness', async () => {
  const signedOut = await startFake(['--signed-out'], { authHelp: 'Please sign in' });
  const { sessionId } = await signedOut.newSession('/tmp');
  await expect(signedOut.prompt(sessionId, 'hi')).rejects.toThrow(/^Please sign in$/);

  const signedIn = await startFake([], { authHelp: 'Please sign in' });
  await expect(signedIn.loadSession('old', '/tmp')).rejects.toThrow('No conversation found');

  const withoutHelp = await startFake(['--signed-out', '--hide-claude-auth']);
  await expect(withoutHelp.newSession('/tmp')).rejects.toThrow('Authentication required');
});

it('reports a Plan only for a nested RequestFeedback, and says when its text is missing', async () => {
  const feedback = { ArtifactMetadata: { RequestFeedback: true } };
  const rawInputs = [
    { Content: '# Top level', RequestFeedback: true },
    { Content: '# No feedback', ArtifactMetadata: { RequestFeedback: false } },
    { Content: '# Not a boolean', ArtifactMetadata: { RequestFeedback: 'true' } },
    { Content: '# No metadata', ArtifactMetadata: null },
    null,
    { ...feedback, Content: ' \n' },
    { ...feedback, Content: 5 },
    feedback,
    { ...feedback, Content: '  # Plan\n' },
  ];
  const client = new AcpClient(
    nodeScript(`setInterval(() => {}, 1000);
    const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
    process.stdin.once('data', (line) => {
      send({ id: JSON.parse(line).id, result: { protocolVersion: 1, agentCapabilities: {} } });
      for (const rawInput of ${JSON.stringify(rawInputs)}) {
        const update = { sessionUpdate: 'tool_call', toolCallId: 't', title: 'Write', rawInput };
        send({ method: 'session/update', params: { sessionId: 's', update } });
      }
    })`),
  );
  onTestFinished(() => client.close());
  const onPlan = vi.fn();
  client.onPlan(onPlan);
  await client.start();
  const missing = [{ missingContent: true }];
  await vi.waitFor(() => expect(onPlan.mock.calls).toEqual([missing, missing, missing, [{ plan: '  # Plan\n' }]]));
});

it('reports a Plan from tool_call_update too, but none that session/load replays', async () => {
  const env = { FAKE_HARNESS_DIR: createTempDir() };
  const first = await startFake([], { env });
  const onPlan = vi.fn();
  const unsubscribe = first.onPlan(onPlan);
  const { sessionId } = await first.newSession('/tmp');
  await first.prompt(sessionId, 'agy-plan-update');
  expect(onPlan.mock.calls).toEqual([[{ plan: '# Par' }], [{ plan: '# Partial, now full' }]]);
  unsubscribe();
  await first.prompt(sessionId, 'agy-plan');
  expect(onPlan).toHaveBeenCalledTimes(2);

  const second = await startFake([], { env });
  const onReplay = vi.fn();
  second.onPlan(onReplay);
  await second.loadSession(sessionId, '/tmp');
  expect(onReplay).not.toHaveBeenCalled();
  await second.prompt(sessionId, 'agy-plan');
  expect(onReplay.mock.calls).toEqual([[{ plan: '# agy Plan' }]]);
});

it.each<[string, Partial<RequestPermissionRequest['toolCall']>, Partial<PermissionRequest>]>([
  [
    'ExitPlanMode with content',
    {
      name: 'ExitPlanMode',
      title: 'Approve Plan',
      content: [{ type: 'content', content: { type: 'text', text: '# From content' } }],
      rawInput: { plan: '# From input' },
    },
    { plan: '# From content' },
  ],
  [
    'ExitPlanMode with only its input',
    { name: 'ExitPlanMode', title: 'Approve Plan', content: [], rawInput: { plan: '# From input' } },
    { plan: '# From input' },
  ],
  [
    'EnterPlanMode by name',
    { name: 'EnterPlanMode', title: 'Plan', content: [], rawInput: {} },
    { plan: undefined, title: 'Enter plan mode (reject to start implementing now)' },
  ],
  [
    'EnterPlanMode by title',
    { title: 'EnterPlanMode' },
    { plan: undefined, title: 'Enter plan mode (reject to start implementing now)' },
  ],
  ['another mode change', { title: 'Other', rawInput: { plan: 5 } }, { plan: undefined, title: 'Other' }],
])('describes %s', async (_, toolCall, expected) => {
  const client = new AcpClient({ command: '' });
  const handler = vi.fn(() => 'reject_once' as const);
  client.onPermissionRequest(handler);
  const request: RequestPermissionRequest = {
    sessionId: 's',
    toolCall: { toolCallId: 't', kind: 'switch_mode', ...toolCall },
    options: [],
  };
  await client['decidePermission'](request, new AbortController().signal);
  expect(handler).toHaveBeenCalledWith(expect.objectContaining(expected), expect.anything());
});
