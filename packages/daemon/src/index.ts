import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EnvManager } from './env-manager.ts';
import { createDaemonServer } from './server.ts';
import { SessionManager } from './session-state.ts';
import { SessionStore } from './store.ts';
import { WorktreeManager } from './worktree-manager.ts';

const host = process.env.RETICLE_HOST ?? '127.0.0.1';
const port = Number(process.env.RETICLE_PORT ?? '4321');
const authToken = process.env.RETICLE_TOKEN;
// Correct from src/, from dist/, and in the desktop bundle, which keeps the same layout.
const webDistDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
const exitOnStdinClose = process.env.RETICLE_EXIT_ON_STDIN_CLOSE === '1';
// A daemon that a Harness starts must not inherit this.
delete process.env.RETICLE_EXIT_ON_STDIN_CLOSE;
const dataDir = path.join(os.homedir(), '.reticle');
const defaultHarness = { name: 'claude-code', spawn: { command: 'claude-agent-acp' } };

const store = new SessionStore(path.join(dataDir, 'reticle.db'));
const envManager = new EnvManager(os.homedir(), store);
try {
  if (envManager.isAccepted) envManager.sync();
} catch (err) {
  console.error('Could not sync the shared environment:', err);
}

const daemon = createDaemonServer({
  host,
  port,
  authToken,
  // npm runs workspace scripts inside the package; INIT_CWD is where the user ran npm.
  defaultRepoPath: process.env.INIT_CWD ?? process.cwd(),
  sessionManager: new SessionManager(
    new WorktreeManager(path.join(dataDir, 'worktrees')),
    store,
    {
      harnesses: { [defaultHarness.name]: defaultHarness.spawn },
      loadMcpServers: () => envManager.loadMcpServers(),
    },
  ),
  envManager,
  defaultHarness,
  webDistDir: fs.existsSync(webDistDir) ? webDistDir : undefined,
});

const addr = await daemon.start();
console.log(`Reticle daemon listening on http://${addr.address}:${addr.port}`);

let stopping = false;
async function shutdown(): Promise<void> {
  // Ctrl-C can arrive twice: from the terminal and forwarded by npm.
  if (stopping) return;
  stopping = true;
  try {
    await daemon.stop();
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// The terminal closed.
process.on('SIGHUP', shutdown);
if (exitOnStdinClose) {
  // The desktop shell holds the other end, so this also fires when the shell crashes.
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.stdin.resume();
}
