# ACP support across the four harnesses

Research for [issue #3](https://github.com/KvassAndVodka/reticle/issues/3). Checked on 2026-11-27 against the official docs, package registries, source repos, and the `--help` output of locally installed CLIs (Claude Code 2.1.331, codex-cli 0.154.0, OpenCode v2.4.1, agy 1.5.17). I did not run a live ACP handshake against any harness. Every claim below comes from docs, source, or help text.

## Answer

All four harnesses can speak ACP v1 over stdio. Two speak it natively (`agy acp`, `opencode acp`). Two need an adapter (Claude Code through `@agentclientprotocol/claude-agent-acp`, Codex through `@agentclientprotocol/codex-acp`). The ACP org now maintains both adapters, and both list the vendor as an author in the ACP registry. So "one protocol for every Harness" is realistic at the transport level and for tool calls and permission requests. Plan reporting is only confirmed for the two adapters. Each harness also adds its own extensions on top of the base protocol (AIR `_meta` extensions, elicitation forms, steering).

## Summary table

| Harness | How it speaks ACP | Launch command | Plans over ACP | Tool calls / progress | Permission requests | ACP version / SDK |
|---|---|---|---|---|---|---|
| Claude Code | Adapter: `@agentclientprotocol/claude-agent-acp` 0.113.0, built on the Claude Agent SDK | `npx @agentclientprotocol/claude-agent-acp` or the release binary | Yes. TodoWrite/Task checklist as `plan_update` (`type: "items"`, `planId: "plan"`), or legacy `plan` for v1 clients without the `plan` capability. Separate plan IDs for ExitPlanMode and subagent checklists | Yes (`tool_call` / `tool_call_update`) | Yes (`session/request_permission`) | v1 default, v2 code paths exist. `@agentclientprotocol/sdk` 2.12.0 |
| Codex | Adapter: `@agentclientprotocol/codex-acp` 2.12.1. It starts the Codex App Server and translates | `npx @agentclientprotocol/codex-acp` | Yes. Checklist as `plan_update` `items` (`planId: "codex-structured-plan"`, every entry `priority: "medium"`). Plan-mode Markdown plan as `plan_update` `markdown` snapshots (at most one every 150 ms) | Yes | Yes | v1 and v2. `@agentclientprotocol/sdk` ~2.9.1 |
| agy (Antigravity CLI) | Native: `agy acp` subcommand | `agy acp` | Unconfirmed (the docs do not mention plans) | Yes | Yes. The turn pauses until allow or deny, and existing permission rules still apply | v1 over stdio. SDK unconfirmed (closed source) |
| OpenCode | Native: `opencode acp` subcommand | `opencode acp` | Unconfirmed (the docs do not mention plans) | Yes (inferred from source, see below) | Yes. Options map to `once` / `always` / `reject` | v1. SDK: see the OpenCode section |

## The ACP spec and SDK today

- The spec repo is [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol). Its README says: "The current stable ACP protocol version is `1`." The wire version is the integer `protocolVersion` exchanged in `initialize`. Crate and schema release numbers do not set wire compatibility.
- Negotiation: the client sends the latest version it supports. The agent replies with that version or its own latest one. If the client does not support that version, it should close the connection. The integer goes up only on breaking changes. Non-breaking additions use capabilities. Source: [Initialization](https://agentclientprotocol.com/protocol/v1/initialization).
- ACP v2 is in preview. The SDK README says: "ACP v2 is in Preview: it is ready to build on, and it is not frozen", and "The v2 wire protocol and these SDK APIs may change incompatibly in any release" ([typescript-sdk README](https://github.com/agentclientprotocol/typescript-sdk)). Draft v2 pages add session fork, archive, and status, plus providers, auth status, and MCP-over-ACP proxy methods ([v2 draft overview](https://agentclientprotocol.com/protocol/v2/draft/overview)).
- Latest spec releases (2026-11-23): Rust crate v1.22.0, schema v1.35.0, schema v2.0.0-beta.4 ([releases](https://github.com/agentclientprotocol/agent-client-protocol/releases)).
- [`@agentclientprotocol/sdk`](https://www.npmjs.com/package/@agentclientprotocol/sdk) is at 2.12.0 (published 2026-11-24). Its repo is [agentclientprotocol/typescript-sdk](https://github.com/agentclientprotocol/typescript-sdk). It had 14 releases between 2.0.2 (2026-10-23) and 2.12.0, so expect fast churn. Entrypoints: `@agentclientprotocol/sdk` (stable v1, the default), `/unstable` (v1 plus unstable features), `/experimental/v2`, and `/experimental/v2/unstable`. The npm package version (2.x) is not the protocol version (1).
- The ACP org also maintains Python, Rust, Kotlin, and Java SDKs, a [registry](https://github.com/agentclientprotocol/registry) of agents, and a test compatibility kit, [acp-tck](https://github.com/agentclientprotocol/acp-tck).
- The old Zed packages are deprecated. `@zed-industries/claude-code-acp` says "renamed to @agentclientprotocol/claude-agent-acp", and `@zed-industries/codex-acp` says "replaced by @agentclientprotocol/codex-acp" (npm `deprecated` field, from `npm view`).

### What the protocol sends, in what form

- **Plans** ([Agent Plan](https://agentclientprotocol.com/protocol/v1/agent-plan)): sent as `session/update` notifications. The legacy `plan` update is one checklist of entries (`content`, `priority` high/medium/low, `status` pending/in_progress/completed). The agent sends the full list on every update. If the client advertises the `plan` capability, agents should send `plan_update` with a session-unique `planId` and a `type` of `items` or `markdown`, plus `plan_removed`. Agents must not send `plan_update` to a client that did not advertise `plan`. On v2, codex-acp sends `plan_update` to every client without a capability check ([codex-acp docs/plans.md](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/plans.md)).
- **Progress / tool calls** ([Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls)): `session/update` with `sessionUpdate: "tool_call"` (requires `toolCallId` and `title`), then `tool_call_update` with only the changed fields. Statuses: `pending`, `in_progress`, `completed`, `failed`. A new `content` array replaces the old one.
- **Permission requests** (same page): the agent sends the request `session/request_permission` with a `toolCall` and `options`. Each option has an `optionId`, a `name`, and a `kind` (`allow_once`, `allow_always`, `reject_once`, `reject_always`). The client replies with the selected `optionId` or `cancelled`. The `kind` is only a UI hint, and the agent owns the scope of "always" decisions.

## Per harness

### Claude Code: adapter

- `claude --help` (2.1.331) shows no `acp` subcommand or flag. Its machine interfaces are `--print` with `--output-format stream-json` and `--permission-prompts host`. I found no native ACP support in Claude Code.
- Adapter: [agentclientprotocol/claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp). Its README says: "This tool implements an ACP agent by using the official Claude Agent SDK". Listed features include "Tool calls (with permission requests)", "TODO lists", nested subagent transcripts, terminals, slash commands, and MCP-over-ACP.
- [package.json](https://github.com/agentclientprotocol/claude-agent-acp/blob/main/package.json) depends on `@agentclientprotocol/sdk` 2.12.0 and `@anthropic-ai/claude-agent-sdk` 0.3.331.
- Plans: [src/plans.ts](https://github.com/agentclientprotocol/claude-agent-acp/blob/main/src/plans.ts) maps the TodoWrite and Task tools to plan ID `"plan"`. It sends `plan_update` / `plan_removed` to v2 clients and to v1 clients with the `plan` capability. Other clients get the legacy `plan`. An approved ExitPlanMode plan and each subagent's TodoWrite list get their own plan IDs.
- Permissions: the repo has `src/permissions/*` and `src/v2/permissions.ts`, and it adds an AIR "permission presentation" extension ([docs/air-extensions.md](https://github.com/agentclientprotocol/claude-agent-acp/blob/main/docs/air-extensions.md)).
- Registry entry [claude-acp](https://github.com/agentclientprotocol/registry/blob/main/claude-acp/agent.json): version 0.113.0, authors "Anthropic, Zed Industries, JetBrains", license "proprietary".
- Terms to check (for another ticket): the Agent SDK docs say that, unless approved before, "Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK". The same docs forbid calling such a product "Claude Code" ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)). How this applies to a single user who drives their own local CLI through the adapter is unconfirmed.

### Codex: adapter

- `codex --help` (0.154.0) shows no `acp` subcommand. Codex's own machine interface is `codex app-server` (marked experimental) and `exec`.
- Adapter: [agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp). Its README says it "starts the Codex App Server, translates ACP requests into Codex operations, and maps Codex events back into the client". It reports shell commands, file changes, permission requests, MCP tool calls, plans, reasoning, token usage, and other events. The README also says: "ACP v2 selects the standard route without capability negotiation" (for subagent sessions), and that background tasks use "standard ACP v2 state", while "ACP v1 retains the Air extension".
- [package.json](https://github.com/agentclientprotocol/codex-acp/blob/main/package.json) depends on `@agentclientprotocol/sdk` ~2.9.1 and bundles `@openai/codex` ^0.172.0. `CODEX_PATH` selects a different Codex binary.
- Plans: see [docs/plans.md](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/plans.md) and the table above. A v1 client without `plan` gets the checklist as legacy `plan` and the Markdown plan as one `agent_message_chunk` when the plan is complete. Codex's `explanation` field is not sent.
- Registry entry [codex-acp](https://github.com/agentclientprotocol/registry/blob/main/codex-acp/agent.json): version 2.12.1, authors "OpenAI, JetBrains s.r.o, Zed Industries", license Apache-2.0.

### agy (Google Antigravity CLI): native

- The tool exists. `agy --help` (1.5.17) lists `acp  Start the Agent Client Protocol (ACP) stdio server`. `agy acp --help` adds `--stdio` (default), `--login`, `--dangerously-skip-permissions`, `--process-per-session`, `--sandbox`, and `--ide-mcp-port`.
- [Other editors (ACP)](https://antigravity.google/docs/ide/extensions/acp/): "The server speaks ACP protocol version 1 over `stdio`" and identifies itself as `Antigravity ACP Server`. Documented features: tool calls shown as they run, edits streamed back as diffs, permission requests that pause the turn until you allow or deny them (existing permission rules still apply), slash commands, session titles, elicitation-form questions, mid-turn steering, model and thinking-level pickers, and session load, resume, list, and close. Cancelling a turn "ends open tool calls and abandons pending permission requests".
- Auth: cached credentials from an interactive `agy` session or `agy acp --login`. Methods: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`, and `terminal-login` (same page).
- Registry entry [antigravity-acp](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json): version 1.5.2, a separate download, `agy-acp-server-*.zip` from dl.google.com, license "proprietary". The binary in the registry is not the `agy acp` subcommand. Whether the two are the same code is unconfirmed.
- Not documented: plans over ACP, session modes over ACP, and the SDK used.

### OpenCode: native

- `opencode --help` (v2.4.1) lists `acp  Start an Agent Client Protocol server`. [OpenCode ACP docs](https://opencode.ai/docs/acp/): the docs use protocol version 1. Features: session load, resume, fork, list, close, and delete; `session/cancel`; config options `model`, `effort`, and `mode`; client MCP over stdio and HTTP (not SSE, not MCP-over-ACP); permission options; and form questions when the client supports `elicitation.form`. The server opens no network port.
- Registry entry [opencode](https://github.com/agentclientprotocol/registry/blob/main/opencode/agent.json): version 2.4.2, the binary runs with the `acp` argument, license MIT, repo [anomalyco/opencode](https://github.com/anomalyco/opencode).
- Permissions: [packages/cli-rs/crates/acp/src/permission.rs](https://github.com/anomalyco/opencode/blob/dev/packages/cli-rs/crates/acp/src/permission.rs) sends `session/request_permission` with a pending tool call, locations, and diff previews. It maps the reply to `once`, `always`, or `reject`.
- SDK: the repo has two ACP implementations. The Rust crate `opencode-acp` has no ACP SDK in its dependencies, so it is a hand-written implementation ([Cargo.toml](https://github.com/anomalyco/opencode/blob/dev/packages/cli-rs/crates/acp/Cargo.toml)). The TypeScript `packages/cli` pins `@agentclientprotocol/sdk` 1.6.0 ([package.json](https://github.com/anomalyco/opencode/blob/dev/packages/cli/package.json)). Which of the two ships in the v2.x binary is unconfirmed.
- Plans over ACP: unconfirmed. The docs do not mention them, and a code search was cut off by the GitHub API rate limit.

## Implications for Reticle

- One ACP client can launch all four harnesses as stdio subprocesses. For Claude Code and Codex, Reticle must ship or install adapter packages that change fast (claude-agent-acp is at 0.113.x and codex-acp has had many 2.x releases).
- Use ACP v1 as the baseline. Every harness documents v1. v2 is a preview that "may change incompatibly in any release".
- Advertise `clientCapabilities.plan` to get identified `plan_update` from the adapters. Also handle the legacy `plan` update, and do not expect plans from agy or OpenCode until that is confirmed.
- Tool-call progress and `session/request_permission` are the common ground across all four. Richer behavior (steering, goals, structured failures, diff patches) is in non-standard extensions that differ per harness.

## Unconfirmed

1. Whether `agy acp` sends plans (`plan` / `plan_update`) or session modes over ACP.
2. Which ACP SDK, if any, `agy acp` uses (closed source).
3. Whether the registry's `agy-acp-server` 1.5.2 download and the `agy acp` subcommand are the same implementation.
4. Whether OpenCode sends plans over ACP.
5. Which OpenCode ACP implementation (the hand-written Rust crate or the TS package on `@agentclientprotocol/sdk` 1.6.0) ships in the v2.x binary.
6. Whether codex-acp and claude-agent-acp advertise v2 by default when the client asks for v2. Source shows v2 code paths, but I did no live handshake.
7. How the Agent SDK's "no claude.ai login for third-party products" rule applies to a single-user local supervisor that drives claude-agent-acp.
8. The actual `initialize` responses (capabilities) of all four harnesses. No live handshake was run.
