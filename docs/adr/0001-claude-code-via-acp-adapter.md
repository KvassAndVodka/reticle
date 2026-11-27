---
status: accepted
---

# Drive Claude Code through the ACP adapter on the user's own subscription

Reticle drives Claude Code through `@agentclientprotocol/claude-agent-acp`, on the same ACP layer as `agy`, with the user's own Claude subscription. The adapter is built on the Claude Agent SDK. The Agent SDK docs say: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products". No approval is published. We accept this risk to keep one protocol for every Harness, as Zed does.

## Guardrails

- Reticle has no Claude login flow. The user signs in with `claude` in a terminal. When no sign-in exists, Reticle tells the user to do that.
- Reticle never reads, stores, or passes Claude tokens.
- Reticle keeps a switch to API key mode (the adapter's `--hide-claude-auth` flag).

## Considered options

- Unmodified interactive `claude` in a terminal, with hooks for the Checkpoints (`PermissionRequest`, and `PreToolUse` on `ExitPlanMode`). The terms clearly allow it. We rejected it because Claude Code then needs a second integration beside ACP. It is the fallback.
- `claude -p` with stream-json, as Vibe Kanban and Crystal do. The docs call it "the Agent SDK via the CLI", so it has the same risk, and it is not ACP.
- The ACP adapter with an API key only. The terms clearly allow it, but the user pays per token.

## Revisit when

Anthropic publishes a statement about third-party Agent SDK or adapter use on a subscription, or the user gets a warning. Then switch to API key mode or to the hooks route.
