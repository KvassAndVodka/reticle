# Reticle

Local, keyboard-first desktop supervision console for running and overseeing parallel coding Sessions across Claude Code and `agy` over ACP v1.

Each Session runs in its own isolated git worktree and branch, starts in plan mode with Markdown + read-only Pele Mermaid SVG diagrams, stops at explicit Checkpoints (Plan approval, permission requests, and diff review), and persists metadata and Checkpoint history locally in `~/.reticle/reticle.db`.

## Prerequisites

- **Node.js ≥ 24** (uses built-in `node:sqlite`)
- **Git**
- **Rust & Tauri v2 system libraries** (only for the desktop shell — on Debian/Ubuntu: `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libssl-dev libsoup-3.0-dev build-essential pkg-config`)
- At least one Harness on `PATH`:
  - **Claude Code:** `npm install -g @agentclientprotocol/claude-agent-acp@0.119.2` (sign in with `claude` in a terminal; no login flow or token storage in Reticle)
  - **`agy`:** `curl -fsSL https://antigravity.google/cli/install.sh | bash` (sign in with `agy` in a terminal)

## Quick start

```bash
npm install
```

### Standalone web + daemon (hot reload)

```bash
# Terminal 1
npm run dev:daemon

# Terminal 2
npm run dev:web
```

Open `http://localhost:5173`. The Vite dev server proxies `/api` and `/ws` to `http://127.0.0.1:4321`.

### Desktop app (Tauri thin shell)

```bash
npm run dev:desktop    # build web + daemon and launch Tauri dev window
npm run build:desktop  # build web + daemon, release binary, and .deb bundle
```

On Arch Linux, run the built release binary directly at `packages/desktop/src-tauri/target/release/reticle-desktop`.

## Testing

```bash
npm run typecheck      # TypeScript check for @reticle/daemon and @reticle/web
npm test               # daemon + web test suites (fake ACP Harness, temp git repos/home)
npm run test:desktop   # build web + daemon and run Rust lifecycle tests
```

### Manual opt-in smoke checks (outside CI)

```bash
npm run smoke:claude -- --signed-out   # verifies auth errors with zero model usage
npm run smoke:claude                   # live plan/streaming/resume/MCP check
npm run smoke:agy                      # strictly user-driven interactive TTY check
```

## Architecture

- [`GLOSSARY.md`](GLOSSARY.md) — domain vocabulary (`Reticle`, `Harness`, `Session`, `Plan`, `Checkpoint`, `Interjection`)
- [`docs/adr/0001-claude-code-via-acp-adapter.md`](docs/adr/0001-claude-code-via-acp-adapter.md) — driving Claude Code via `@agentclientprotocol/claude-agent-acp`
- [`docs/adr/0002-tauri-shell-with-ts-daemon.md`](docs/adr/0002-tauri-shell-with-ts-daemon.md) — thin Tauri shell over the Node.js 24+ TypeScript daemon (REST + WebSocket, zero Session state in Rust)

Packages:
- `packages/daemon` — ACP client, Session state machine, git worktree manager, SQLite store (`node:sqlite`), `~/.agents` environment sync, HTTP/WS server, and static UI serving
- `packages/web` — React + Vite + TypeScript UI with Pele Mermaid SVG rendering
- `packages/desktop` — thin Tauri v2 native wrapper that starts/stops the daemon sidecar via stdin EOF and process-group cleanup
