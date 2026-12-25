import { writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionCounter = 0;
let sessionCwd;
let mode = 'default';
/** The last Plan was rejected; the next prompt is feedback on it. */
let revising = false;

let requestCounter = 0;
/** Resolvers for requests sent to the client, by id. */
const pendingRequests = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function update(sessionId, body) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } });
}

function say(sessionId, text) {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}

function writeFile(name, content) {
  if (mode === 'plan') throw new Error(`Cannot write ${name} in plan mode`);
  writeFileSync(path.join(sessionCwd, name), content);
}

/** Resolves with the client's `RequestPermissionOutcome`. */
function requestPermission(sessionId, toolCall) {
  const id = `fake-request-${++requestCounter}`;
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: id, ...toolCall },
      options: [
        // First, like Claude's adapter, so that picking any "allow" option picks the wrong one.
        { optionId: 'always', name: 'Yes, and never ask again', kind: 'allow_always' },
        { optionId: 'once', name: 'Yes', kind: 'allow_once' },
        { optionId: 'no', name: 'No', kind: 'reject_once' },
      ],
    },
  });
  return new Promise((resolve) => pendingRequests.set(id, (result) => resolve(result.outcome)));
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
    title: 'Ready to code?',
    content: [{ type: 'content', content: { type: 'text', text: plan } }],
  });
  if (outcome.optionId === 'always') throw new Error('Reticle must never choose allow_always');
  revising = outcome.optionId !== 'once';
  if (!revising) {
    mode = 'default';
    update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId: mode });
  }
  return !revising;
}

async function handlePrompt(sessionId, text) {
  if (text === 'crash') {
    process.stderr.write('fake harness crashed\n');
    process.exit(3);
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
  if (text === 'permission') {
    const outcome = await requestPermission(sessionId, { kind: 'execute', title: 'rm -rf build' });
    say(sessionId, `Permission: ${outcome.optionId}`);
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

  if (msg.id === undefined) return;
  const respond = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const respondError = (message) => send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message } });

  if (msg.method === undefined) {
    pendingRequests.get(msg.id)?.(msg.result);
    pendingRequests.delete(msg.id);
    return;
  }

  if (msg.method === 'initialize') {
    respond({
      protocolVersion: 1,
      agentCapabilities: {},
      agentInfo: { name: 'fake-harness', version: '0.1.0' },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionCounter += 1;
    sessionCwd = msg.params.cwd;
    const availableModes = [{ id: 'default', name: 'Default' }];
    if (!process.argv.includes('--no-plan-mode')) availableModes.push({ id: 'plan', name: 'Plan' });
    respond({
      sessionId: `fake-session-${sessionCounter}`,
      modes: { currentModeId: mode, availableModes },
    });
    return;
  }

  if (msg.method === 'session/set_mode') {
    // Like Claude's adapter, no `current_mode_update` follows.
    mode = msg.params.modeId;
    respond({});
    return;
  }

  if (msg.method === 'session/prompt') {
    const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = promptBlocks.map((b) => b?.text ?? '').join('');
    if (promptText === 'hang') return;
    handlePrompt(msg.params?.sessionId ?? 'fake-session-1', promptText).then(
      () => respond({ stopReason: 'end_turn' }),
      (err) => respondError(err.message),
    );
  }
});
