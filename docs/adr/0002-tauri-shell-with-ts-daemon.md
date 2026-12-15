---
status: accepted
---

# Package Reticle as a Tauri shell around a TypeScript daemon

Reticle v1 ships as a Tauri desktop app that acts only as a thin native shell around a local Node.js 22+ / TypeScript sidecar daemon. The React + Vite + TypeScript UI talks to the daemon over HTTP (REST/JSON) for user actions and WebSocket for live Session streams. All core logic (ACP client, Session state machine, git worktree manager, `~/.agents` symlinker, and `~/.reticle/reticle.db` via `node:sqlite`) lives in the TypeScript daemon. This keeps the codebase in one language while the maintainer learns JS/TS and React, and preserves a network boundary for phone-browser AFK access (e.g., over Tailscale) and future self-hosting without rewriting the backend.

## Guardrails

- Tauri's Rust layer stays thin: launch and stop the sidecar daemon, open the webview, and handle desktop window/OS plumbing only. Never put Session state, ACP logic, or persistence behind Tauri `invoke()` IPC.
- Every UI action works over HTTP REST and every live update streams over WebSocket, so the exact same React build can run in a desktop Tauri window or a phone/remote browser.
- When bound beyond `127.0.0.1` (for phone AFK or self-hosting), require authentication (e.g., a bearer token) in front of HTTP and WebSocket endpoints.

## Considered options

- Pure Tauri with a Rust backend and `invoke()` IPC. Smaller binary and no Node sidecar, but forces learning Rust alongside JS/TS and React, and Tauri IPC cannot be reached from a phone browser or remote host without adding an HTTP/WebSocket server anyway.
- Browser-only web app + local daemon (no Tauri). Simpler packaging, but lacks a native desktop app window and desktop notifications.
- JSON-RPC over a single WebSocket for both actions and streaming. Avoids separate `fetch` calls, but is harder to inspect in DevTools or `curl` and less resilient to flaky phone Wi-Fi reconnects than REST + WebSocket.

## Revisit when

Bundle size or sidecar startup latency becomes a real user complaint, or the maintainer wants to rewrite performance-critical daemon modules in Rust behind the same HTTP/WebSocket contract.
