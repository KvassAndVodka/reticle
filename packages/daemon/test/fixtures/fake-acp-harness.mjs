import { writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionCounter = 0;
let sessionCwd;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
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

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: 'fake-harness', version: '0.1.0' },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionCounter += 1;
    sessionCwd = msg.params.cwd;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: `fake-session-${sessionCounter}`,
        modes: {
          currentModeId: 'default',
          availableModes: [{ id: 'default', name: 'Default' }],
        },
      },
    });
    return;
  }

  if (msg.method === 'session/prompt') {
    const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = promptBlocks.map((b) => b?.text ?? '').join('');
    const sessionId = msg.params?.sessionId ?? 'fake-session-1';

    if (promptText === 'hang') return;
    if (promptText === 'crash') {
      process.stderr.write('fake harness crashed\n');
      process.exit(3);
    }
    const write = promptText.match(/^write (\S+) (.*)$/s);
    if (write) writeFileSync(path.join(sessionCwd, write[1]), write[2]);

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Echo: ' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: promptText },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
