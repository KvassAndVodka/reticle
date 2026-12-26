import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
/** Where transcripts survive this process. Without it, no session can be loaded again. */
const transcriptDir = process.env.FAKE_HARNESS_DIR;
const signedOut = process.argv.includes('--signed-out') || process.env.FAKE_AUTH_STATE === 'unauthenticated';
const hidesClaudeAuth = process.argv.includes('--hide-claude-auth');
/** A client must never log or show this. */
const accounts = [{ label: 'Claude Max', email: 'person@example.com', active: true }];
let sessionCwd;
/** What the client sent with the last `session/new` or `session/load`. */
let mcpServers;
let mode = 'default';
/** The last Plan was rejected; the next prompt is feedback on it. */
let revising = false;

let requestCounter = 0;
/** Resolvers for requests sent to the client, by id. */
const pendingRequests = new Map();

/** The current turn. `promise` resolves when the client cancels it. */
let turn;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function update(sessionId, body) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } });
}

function sayAgain(sessionId, text) {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}

const transcriptOf = (sessionId) => path.join(transcriptDir, `${sessionId}.jsonl`);

/** Add chunks to the transcript. The first prompt creates it, as in Claude's adapter. */
function remember(sessionId, ...chunks) {
  if (transcriptDir) appendFileSync(transcriptOf(sessionId), chunks.map((text) => `${JSON.stringify(text)}\n`).join(''));
}

function say(sessionId, text) {
  remember(sessionId, text);
  sayAgain(sessionId, text);
}

function modes() {
  const availableModes = [{ id: 'default', name: 'Default' }];
  if (!process.argv.includes('--no-plan-mode')) availableModes.push({ id: 'plan', name: 'Plan' });
  return { currentModeId: mode, availableModes };
}

function writeFile(name, content) {
  if (mode === 'plan') throw new Error(`Cannot write ${name} in plan mode`);
  writeFileSync(path.join(sessionCwd, name), content);
}

const ALL_OPTIONS = [
  // First, like Claude's adapter, so that picking any "allow" option picks the wrong one.
  { optionId: 'always', name: 'Yes, and never ask again', kind: 'allow_always' },
  { optionId: 'once', name: 'Yes', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
];

/** Resolves with the client's `RequestPermissionOutcome`. */
function requestPermission(sessionId, toolCall, options = ALL_OPTIONS) {
  const id = `fake-request-${++requestCounter}`;
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: id, ...toolCall },
      options,
    },
  });
  return new Promise((resolve) => pendingRequests.set(id, (result) => resolve(result.outcome)));
}

/** Ask to run `command`. Resolves with the chosen option id, or `cancelled`. */
async function askToRun(sessionId, command, options) {
  const outcome = await requestPermission(
    sessionId,
    {
      kind: 'execute',
      title: command,
      rawInput: { command, timeout: 5 },
      locations: [{ path: path.join(sessionCwd, 'build'), line: 1 }],
    },
    options,
  );
  return outcome.optionId ?? outcome.outcome;
}

/** Block on a Plan. Returns true once it is approved. */
async function proposePlan(sessionId, summary) {
  const plan = `# Plan

${summary}

## Trade-offs

| Option | Cost |
| --- | --- |
| One file | Low |

## Steps

1. Write the file
2. Finish the turn

\`\`\`mermaid
flowchart LR
  A[Plan] --> B[Write]
\`\`\`
`;
  const outcome = await requestPermission(sessionId, {
    kind: 'switch_mode',
    name: 'ExitPlanMode',
    title: 'Approve Plan',
    content: [{ type: 'content', content: { type: 'text', text: plan } }],
    rawInput: { plan },
  });
  if (outcome.optionId === 'always') throw new Error('Reticle must never choose allow_always');
  revising = outcome.optionId === 'no';
  const approved = outcome.optionId === 'once';
  if (approved) {
    mode = 'default';
    update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: mode });
  }
  return approved;
}

/** Like agy: write the Plan as an artifact, and go on without waiting for an answer. */
function announcePlan(sessionId, Content, sessionUpdate = 'tool_call') {
  update(sessionId, {
    sessionUpdate,
    toolCallId: 'agy-plan',
    title: 'Write implementation_plan.md',
    rawInput: { TargetFile: 'implementation_plan.md', Content, ArtifactMetadata: { RequestFeedback: true } },
  });
}

const AGY_OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
];

async function handlePrompt(sessionId, text) {
  if (text === 'agy-plan' || text === 'agy-plan-background') {
    announcePlan(sessionId, '# agy Plan');
    say(sessionId, 'Please review the Plan.');
    // Like 'background-permission' below, while the user reads the Plan.
    if (text === 'agy-plan-background') {
      setTimeout(async () => say(sessionId, `Permission: ${await askToRun(sessionId, 'too late')}`), 50);
    }
    return;
  }
  if (text === 'agy-plan-update') {
    announcePlan(sessionId, '# Par');
    announcePlan(sessionId, '# Partial, now full', 'tool_call_update');
    return;
  }
  if (text === 'agy-plan-missing') {
    announcePlan(sessionId);
    return;
  }
  if (text === 'agy-permission') {
    say(sessionId, `Permission: ${await askToRun(sessionId, 'npm test', AGY_OPTIONS)}`);
    return;
  }
  if (text === 'crash') {
    process.stderr.write('fake harness crashed\n');
    process.exit(3);
  }
  if (text === 'mcp') {
    // Not in the transcript, so that a replay cannot pass for the servers of `session/load`.
    sayAgain(sessionId, JSON.stringify(mcpServers));
    return;
  }
  if (text === 'env') {
    // Only whether they are set.
    const has = (key) => process.env[key] !== undefined;
    const report = {
      apiKey: has('ANTHROPIC_API_KEY'),
      oauthToken: has('CLAUDE_CODE_OAUTH_TOKEN'),
      hidesClaudeAuth,
    };
    sayAgain(sessionId, JSON.stringify(report));
    return;
  }
  if (text === 'enter-plan') {
    const toolCall = { kind: 'switch_mode', name: 'EnterPlanMode', title: 'EnterPlanMode', content: [], rawInput: {} };
    const outcome = await requestPermission(sessionId, toolCall);
    say(sessionId, `Permission: ${outcome.optionId}`);
    return;
  }
  if (revising) {
    if (await proposePlan(sessionId, `Revised in ${mode} mode: ${text}`)) writeFile('planned.txt', 'revised');
    return;
  }
  if (text === 'plan') {
    if (await proposePlan(sessionId, 'First draft')) writeFile('planned.txt', 'approved');
    return;
  }
  if (text === 'replan') {
    writeFile('first.txt', 'first');
    if (await proposePlan(sessionId, 'Updated Plan')) writeFile('second.txt', 'second');
    return;
  }
  const ask = text === 'permission' ? 'rm -rf build' : text.match(/^ask (.*)$/s)?.[1];
  if (ask) {
    const answer = await askToRun(sessionId, ask);
    if (answer === 'cancelled' && !turn.cancelled) throw new Error('Request cancelled before session/cancel');
    say(sessionId, `Permission: ${answer}`);
    return;
  }
  if (text === 'multi-permission') {
    const answers = await Promise.all([askToRun(sessionId, 'first'), askToRun(sessionId, 'second')]);
    say(sessionId, `Permissions: ${answers.join(', ')}`);
    return;
  }
  if (text === 'withdraw-permission') {
    const first = askToRun(sessionId, 'first');
    const requestId = `fake-request-${requestCounter}`;
    const second = askToRun(sessionId, 'second');
    // Late enough for the first request to reach the user.
    await delay(100);
    send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId } });
    say(sessionId, `Permissions: ${(await Promise.all([first, second])).join(', ')}`);
    return;
  }
  if (text === 'permission-always-only') {
    say(sessionId, `Permission: ${await askToRun(sessionId, 'rm -rf build', [ALL_OPTIONS[0]])}`);
    return;
  }
  if (text === 'background-permission') {
    // Like a background subagent: it asks after the turn has ended.
    setTimeout(async () => say(sessionId, `Permission: ${await askToRun(sessionId, 'rm -rf build')}`), 50);
    return;
  }
  if (text === 'slow') {
    say(sessionId, 'Working');
    await turn.promise;
    return;
  }
  if (text === 'slow-permission') {
    await turn.promise;
    say(sessionId, `Permission: ${await askToRun(sessionId, 'too late')}`);
    return;
  }
  const switchMode = text.match(/^enter (\S+) mode$/);
  if (switchMode) {
    mode = switchMode[1];
    update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: mode });
    return;
  }
  const write = text.match(/^write (\S+) (.*)$/s);
  if (write) writeFile(write[1], write[2]);

  say(sessionId, 'Echo: ');
  say(sessionId, text);
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id === undefined) {
    if (msg.method === 'session/cancel' && turn) {
      turn.cancelled = true;
      turn.resolve();
    }
    return;
  }
  const respond = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const respondError = (message, code = -32603, data = undefined) =>
    send({ jsonrpc: '2.0', id: msg.id, error: { code, message, data } });
  const requireAuth = () => respondError('Authentication required', -32000, { accounts });

  if (msg.method === undefined) {
    pendingRequests.get(msg.id)?.(msg.result);
    pendingRequests.delete(msg.id);
    return;
  }

  if (msg.method === 'initialize') {
    respond({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: !process.argv.includes('--no-load'),
        ...(process.argv.includes('--mcp-http') && { mcpCapabilities: { http: true } }),
      },
      agentInfo: { name: 'fake-harness', version: '0.1.0' },
    });
    return;
  }

  if (msg.method === 'auth/status' && !process.argv.includes('--no-auth-status')) {
    respond({ state: signedOut ? 'unauthenticated' : 'authenticated', accounts });
    return;
  }

  if (msg.method === 'session/new') {
    if (signedOut && hidesClaudeAuth) {
      requireAuth();
      return;
    }
    sessionCwd = msg.params.cwd;
    mcpServers = msg.params.mcpServers;
    respond({ sessionId: `fake-session-${randomUUID()}`, modes: modes() });
    return;
  }

  if (msg.method === 'session/load') {
    const { sessionId, cwd } = msg.params;
    if (!transcriptDir || !existsSync(transcriptOf(sessionId))) {
      respondError(`No conversation found with session ID: ${sessionId}`);
      return;
    }
    sessionCwd = cwd;
    mcpServers = msg.params.mcpServers;
    update(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old prompt' } });
    const lines = readFileSync(transcriptOf(sessionId), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) sayAgain(sessionId, JSON.parse(line));
    // History too: a client that takes these for the current mode gets it wrong.
    for (const currentModeId of ['plan', 'default']) {
      update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId });
    }
    // History as well: the user decided this Plan long ago.
    announcePlan(sessionId, '# Old agy Plan');
    respond({ modes: modes() });
    return;
  }

  if (msg.method === 'session/set_mode') {
    // Like Claude's adapter, no `current_mode_update` follows.
    mode = msg.params.modeId;
    respond({});
    return;
  }

  if (msg.method === 'session/prompt') {
    if (signedOut) {
      requireAuth();
      return;
    }
    const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = promptBlocks.map((b) => b?.text ?? '').join('');
    const { sessionId } = msg.params;
    remember(sessionId);
    // Never ends its turn, not even after session/cancel.
    if (promptText === 'hang' || promptText === 'uncancellable') return;
    const thisTurn = { cancelled: false, ...Promise.withResolvers() };
    turn = thisTurn;
    handlePrompt(sessionId, promptText).then(
      () => respond({ stopReason: thisTurn.cancelled ? 'cancelled' : 'end_turn' }),
      (err) => respondError(err.message),
    );
    return;
  }

  respondError(`"Method not found": ${msg.method}`, -32601);
});
