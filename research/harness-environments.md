# How harnesses load skills, instructions, MCP config, and hooks

Research for [issue #4](https://github.com/KvassAndVodka/reticle/issues/4). Checked on 2026-11-27 against each vendor's official docs. Earlier brainstorm claims were not used. "Unconfirmed" means the primary source did not say.

## Short answer

All four harnesses use the same skill file format (`SKILL.md` with YAML frontmatter that has `name` and `description`), and all of them read Markdown instruction files. The differences are in **where** they look, and in the MCP and hooks formats. Claude Code and Antigravity use JSON with an `mcpServers` key. OpenCode uses JSON with `mcp.servers`. Codex uses TOML with `[mcp_servers.<name>]`. Hooks are JSON event maps in Claude Code, Codex, and `agy`, each with a different shape. In OpenCode, hooks are TypeScript plugin code only.

## Sources

- Claude Code: [memory](https://code.claude.com/docs/en/memory), [skills](https://code.claude.com/docs/en/skills), [MCP](https://code.claude.com/docs/en/mcp), [hooks](https://code.claude.com/docs/en/hooks)
- Codex: [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md), [skills](https://learn.chatgpt.com/docs/build-skills), [MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [hooks](https://learn.chatgpt.com/docs/hooks). The old `developers.openai.com/codex/*` URLs now redirect (HTTP 308) to these pages.
- Antigravity `agy`: [customization discovery](https://antigravity.google/docs/customization-discovery/), [rules](https://antigravity.google/docs/rules), [skills](https://antigravity.google/docs/skills), [MCP](https://antigravity.google/docs/mcp), [hooks](https://antigravity.google/docs/hooks), [plugins](https://antigravity.google/docs/plugins?tab=cli), [CLI repo](https://github.com/google-antigravity/antigravity-cli)
- OpenCode: [rules](https://opencode.ai/docs/rules), [skills](https://opencode.ai/docs/skills), [MCP servers](https://opencode.ai/docs/mcp-servers), [config](https://opencode.ai/docs/config), [plugins](https://opencode.ai/docs/plugins), [plugin server hooks](https://opencode.ai/docs/build/plugins/server), [agents](https://opencode.ai/docs/agents)

## Comparison table

| | Claude Code | Codex | Antigravity `agy` | OpenCode |
|---|---|---|---|---|
| Project instructions | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/*.md`. `AGENTS.md` only if no `CLAUDE.md` (default) | `AGENTS.override.md`, else `AGENTS.md`, else `project_doc_fallback_filenames` | `AGENTS.md`, `GEMINI.md`, `.agents/AGENTS.md`, `.agents/GEMINI.md`, `.agents/rules/*.md` | `AGENTS.md`, else `CLAUDE.md` per directory; plus `instructions` array |
| User instructions | `~/.claude/CLAUDE.md` | `~/.codex/AGENTS.override.md` or `~/.codex/AGENTS.md` (`CODEX_HOME`) | `~/.gemini/{AGENTS,GEMINI}.md`, `~/.gemini/config/{AGENTS,GEMINI}.md`, `~/.gemini/config/rules/*.md` | `~/.config/opencode/AGENTS.md`, else `~/.claude/CLAUDE.md` |
| Project skills | `.claude/skills/<name>/SKILL.md` | `.agents/skills` (cwd up to repo root) | `.agents/skills/<name>/SKILL.md` (up to repo root) | `.opencode/skills`, `.claude/skills`, `.agents/skills` |
| User skills | `~/.claude/skills/` | `$HOME/.agents/skills` | `~/.gemini/config/skills/`; CLI-only `~/.gemini/antigravity-cli/skills/`, `~/.gemini/skills/` | `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills` |
| MCP file | `.mcp.json` (project); `~/.claude.json` (user, local) | `~/.codex/config.toml`; `.codex/config.toml` (trusted projects) | `~/.gemini/config/mcp_config.json`; `.agents/mcp_config.json` | `opencode.json(c)` (global and project) |
| MCP format | JSON `mcpServers.<name>` | TOML `[mcp_servers.<name>]` | JSON `mcpServers.<name>` | JSON(C) `mcp.servers.<name>` |
| Hooks file | `hooks` key in `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json` | `~/.codex/hooks.json`, `.codex/hooks.json`, or `[hooks]` in `config.toml` | `~/.gemini/config/hooks.json`, `.agents/hooks.json` | None as config. TypeScript plugins in `.opencode/plugins/`, `~/.config/opencode/plugins/` |

## Claude Code

### Instructions

- Load order, broadest first: managed policy (`/etc/claude-code/CLAUDE.md` on Linux), `~/.claude/CLAUDE.md`, project `./CLAUDE.md` or `./.claude/CLAUDE.md`, then `./CLAUDE.local.md`. [memory](https://code.claude.com/docs/en/memory)
- It loads `CLAUDE.md` and `CLAUDE.local.md` from the working directory and every directory above it. All files are concatenated, root first. Subdirectory files load on demand when Claude reads a file there. [memory](https://code.claude.com/docs/en/memory)
- `@path` imports, up to four hops deep. [memory](https://code.claude.com/docs/en/memory)
- `.claude/rules/*.md` (recursive), with optional `paths` frontmatter to scope a rule to files. [memory](https://code.claude.com/docs/en/memory)
- `AGENTS.md`: by default Claude Code reads `AGENTS.md` and `.claude/AGENTS.md` **only** when there is no `CLAUDE.md`, `.claude/CLAUDE.md`, or `CLAUDE.local.md` in the working directory or above. You can change this with the **Project instructions** setting (`claude-md-or-agents-md` is the default, or `claude-md-and-agents-md`, `claude-md`, `managed-only`). It needs v2.1.277 or later. It does not read `AGENTS.local.md`, `AGENTS.override.md`, or anything under `.agents/`. [memory](https://code.claude.com/docs/en/memory#agents-md)

### Skills

- Locations: managed (`/etc/claude-code/.claude/skills/` on Linux), `~/.claude/skills/<name>/SKILL.md`, project `.claude/skills/<name>/SKILL.md`, nested `<subdir>/.claude/skills/`, `--add-dir` directories, and plugins (`<plugin>/skills/`, namespaced `plugin:skill`). [skills](https://code.claude.com/docs/en/skills)
- Same-name precedence: enterprise, then personal, then project. [skills](https://code.claude.com/docs/en/skills)
- It follows the [Agent Skills](https://agentskills.io) standard and adds many extra frontmatter fields (`when_to_use`, `allowed-tools`, `context: fork`, `hooks`, `paths`, `model`, and others). Unknown fields are ignored. [skills](https://code.claude.com/docs/en/skills)
- The docs do not list `.agents/skills` as a skill location. [skills](https://code.claude.com/docs/en/skills)
- Legacy `.claude/commands/*.md` still works. [skills](https://code.claude.com/docs/en/skills)

### MCP

- Scopes: local (default, `~/.claude.json` under `projects.<path>.mcpServers`), project (`.mcp.json` at the project root), user (`~/.claude.json`). Plugins use `.mcp.json` at the plugin root or `mcpServers` in `plugin.json`. [MCP](https://code.claude.com/docs/en/mcp)
- Precedence: local, then project, then user, then plugin, then claude.ai connectors. The whole entry wins, and fields are not merged. [MCP](https://code.claude.com/docs/en/mcp)
- Entry fields: `type` (`stdio`, `http`, `sse`, `ws`), `command`, `args`, `env`, `url`, `headers`, `timeout`. `${VAR}` and `${VAR:-default}` expansion. Project `.mcp.json` servers need approval. [MCP](https://code.claude.com/docs/en/mcp)

### Hooks

- They live in the `hooks` key of `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json`, and managed settings. Also in plugin `hooks/hooks.json` and in skill or subagent frontmatter. [hooks](https://code.claude.com/docs/en/hooks)
- Shape: `hooks.<Event>[] -> { matcher, hooks: [{ type, command, ... }] }`. Handler types are `command`, `http`, `mcp_tool`, `prompt`, `agent`. Hooks merge across levels, and the same handler runs once. [hooks](https://code.claude.com/docs/en/hooks)

## Codex

### Instructions

- Global: `~/.codex` (or `CODEX_HOME`) reads `AGENTS.override.md` if it exists, else `AGENTS.md`. [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- Project: it walks from the project root (usually the Git root) down to the cwd. In each directory it takes the first of `AGENTS.override.md`, `AGENTS.md`, or a name in `project_doc_fallback_filenames` (`config.toml`). Files are concatenated, global first, and nearer files come later. [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- Combined size cap: `project_doc_max_bytes`, default 32 KiB. [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- The docs do not say that `CLAUDE.md` is read by default. You can add it through `project_doc_fallback_filenames`, but it is used only in directories with no `AGENTS.md`. [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)

### Skills

- Locations: `$CWD/.agents/skills` up to `$REPO_ROOT/.agents/skills`, user `$HOME/.agents/skills`, admin `/etc/codex/skills`, and bundled system skills. [skills](https://learn.chatgpt.com/docs/build-skills)
- `SKILL.md` needs `name` and `description`. An optional `agents/openai.yaml` adds UI metadata, `policy.allow_implicit_invocation`, and tool dependencies. [skills](https://learn.chatgpt.com/docs/build-skills)
- Skills with the same name are not merged, and both appear. Symlinked skill folders work. You turn skills off with `[[skills.config]]` in `config.toml`. [skills](https://learn.chatgpt.com/docs/build-skills)

### MCP

- TOML: `[mcp_servers.<name>]` in `~/.codex/config.toml`, or `.codex/config.toml` for trusted projects. The CLI, IDE extension, and desktop app share this config. [MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
- stdio fields: `command`, `args`, `env`, `env_vars`, `cwd`. HTTP fields: `url`, `bearer_token_env_var`, `http_headers`, `env_http_headers`. Also `enabled_tools`, `disabled_tools`, `startup_timeout_sec`, `tool_timeout_sec`. [MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
- Plugin HTTP servers can declare OAuth in the plugin's `.mcp.json`. [MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)
- **Unconfirmed:** the precedence between user and project `config.toml` for the same server name. The page does not state it.

### Hooks

- `hooks.json` (JSON) at `/etc/codex/hooks.json`, `~/.codex/hooks.json`, trusted project `.codex/hooks.json`, and plugin `hooks/hooks.json`. They can also go inline as `[hooks]` in `config.toml`, or as managed hooks in `requirements.toml`. [hooks](https://learn.chatgpt.com/docs/hooks)
- The shape is the same as Claude Code: a matcher group with `matcher` and a `hooks` array. Handler types are `command` and `mcp_tool`. `prompt` and `agent` handlers are parsed but skipped. [hooks](https://learn.chatgpt.com/docs/hooks)
- Events: `SessionStart`, `SessionEnd`, `PreToolUse`, `PermissionRequest`, `PostToolUse`, `PreModelRequest`, `PostModelRequest`, `PreCompact`, `PostCompact`, `UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `Stop`, `Interrupt`. [hooks](https://learn.chatgpt.com/docs/hooks)
- Non-managed hooks need trust, which is tied to the hook's hash (`/hooks`). All matching sources run, so a duplicate command can run twice. [hooks](https://learn.chatgpt.com/docs/hooks)
- The docs say Codex sets `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA` "for compatibility with existing plugin hooks". They do not claim full schema compatibility with Claude Code. [hooks](https://learn.chatgpt.com/docs/hooks)

## Antigravity CLI (`agy`)

The product exists. Google ships it as the Antigravity CLI, started with `agy` ([repo](https://github.com/google-antigravity/antigravity-cli)). The CLI and the desktop app share most discovery rules. Where they differ, this section says so.

### Discovery model

- Workspace: `.agents/` plus `AGENTS.md` and `GEMINI.md`. Personal: `~/.gemini/config/` plus `~/.gemini/AGENTS.md` and `~/.gemini/GEMINI.md`. The legacy folders `.agent/`, `_agents/`, and `_agent/` still work. [customization discovery](https://antigravity.google/docs/customization-discovery/)
- Search goes from the workspace folder **up** to the repo root (the folder with `.git`). Subfolders **below** the workspace are not searched. Scan depth is one level. [customization discovery](https://antigravity.google/docs/customization-discovery/)
- The JSON manifests `skills.json`, `rules.json`, `agents.json`, and `plugins.json` (with `entries`, `inherits`, `exclude`) can pull in shared folders by absolute path. This is the built-in way to share one setup across projects. [customization discovery](https://antigravity.google/docs/customization-discovery/)

### Instructions (rules)

- Per directory, up to the repo root: `AGENTS.md` or `GEMINI.md`, `.agents/AGENTS.md` or `.agents/GEMINI.md`, and `.agents/rules/*.md`. [rules](https://antigravity.google/docs/rules)
- Global: `~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.gemini/config/AGENTS.md`, `~/.gemini/config/GEMINI.md` (no frontmatter, always on), and `~/.gemini/config/rules/*.md` (frontmatter required). [rules](https://antigravity.google/docs/rules)
- Files in `rules/` must have a `trigger` frontmatter value (`always_on`, `model_decision`, `glob`, `manual`). If not, they are silently dropped. All rules are combined. Limits: 24,000 bytes per file and a 20,000-token budget for always-on rules. [rules](https://antigravity.google/docs/rules)
- The docs do not list `CLAUDE.md` as a source. [rules](https://antigravity.google/docs/rules)

### Skills

- `.agents/skills/<name>/SKILL.md` (also in parent folders up to the repo root) and `~/.gemini/config/skills/`, which the CLI and the app share. CLI-only: `~/.gemini/antigravity-cli/skills/` and `~/.gemini/skills/`, which override all others. Plugin skills are under `~/.gemini/config/plugins/<plugin>/skills/`. [skills](https://antigravity.google/docs/skills), [customization discovery](https://antigravity.google/docs/customization-discovery/)
- Frontmatter: `description` (required) and `name` (optional, defaults to the folder name). [skills](https://antigravity.google/docs/skills)
- Same-name precedence: per-user folder in the repo, then workspace, then personal, then built-in. CLI-only folders win over all of these. [customization discovery](https://antigravity.google/docs/customization-discovery/)

### MCP

- JSON `mcpServers` in `~/.gemini/config/mcp_config.json` (global) and `<workspace>/.agents/mcp_config.json`, plus `<plugin-root>/mcp_config.json`. [MCP](https://antigravity.google/docs/mcp)
- Fields: `command` or `serverUrl` (`url` also works), `args`, `env`, `cwd`, `headers`, `oauth`, `disabled`, `enabledTools`, `disabledTools`, `timeoutSeconds`. The SSE transport and `httpUrl` are not supported. [MCP](https://antigravity.google/docs/mcp)
- **Unconfirmed:** the merge or precedence between the global and workspace `mcp_config.json`. The docs do not state it. [MCP](https://antigravity.google/docs/mcp)
- **Unconfirmed:** whether the desktop app reads the same JSON files. The docs say only to use "Copy Config File Path". [MCP](https://antigravity.google/docs/mcp)

### Hooks

- `.agents/hooks.json` and `~/.gemini/config/hooks.json`, plus plugin `hooks.json`. The CLI does **not** load hooks from `~/.gemini/antigravity-cli/settings.json`. [hooks](https://antigravity.google/docs/hooks)
- Shape: the top-level keys are **named hooks**, and each one maps event keys. Events are `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`. Only the tool events take `matcher` groups. Only `type: "command"` is supported, with a 30 s default timeout. [hooks](https://antigravity.google/docs/hooks)
- Tool names differ from Claude Code (for example `run_command` and `view_file`), so matchers do not carry over. [hooks](https://antigravity.google/docs/hooks)
- **Unconfirmed:** the precedence or merge between hook levels. The docs do not state it. [hooks](https://antigravity.google/docs/hooks)

### Plugins and imports

- `agy plugin import` reads from `~/.gemini/extensions/` and `~/.claude/plugins/`. This is the only documented path that brings Claude Code assets into another harness. [plugins](https://antigravity.google/docs/plugins?tab=cli)
- **Unconfirmed:** what an import of a Claude Code plugin converts (for example, how it maps hooks and MCP). The page does not say.

## OpenCode

### Instructions

- Global `~/.config/opencode/AGENTS.md`, else `~/.claude/CLAUDE.md`. Project: `AGENTS.md` from the workspace up to the project root. In each directory, `AGENTS.md` wins over `CLAUDE.md`. Nested files load when the agent reads a file there. All files are combined. [rules](https://opencode.ai/docs/rules)
- An `instructions` array in `opencode.json(c)` takes paths, globs, `~/` paths, and URLs. [rules](https://opencode.ai/docs/rules)
- `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1` skips `CLAUDE.md`. `OPENCODE_DISABLE_CLAUDE_CODE=1` also skips `.claude` skills. [rules](https://opencode.ai/docs/rules)

### Skills

- Global `~/.config/opencode/skills`, with compatibility paths `~/.claude/skills` and `~/.agents/skills`. Project `.opencode/skills`, `.claude/skills`, `.agents/skills` (upward search). The `skills` array in config takes paths and HTTP catalogs. [skills](https://opencode.ai/docs/skills)
- Both a directory `SKILL.md` and a flat `<name>.md` work. The skill ID comes from the path, not from `name`. [skills](https://opencode.ai/docs/skills)
- Precedence, lowest first: built-in, `.claude/skills`, `.agents/skills`, `~/.config/opencode/skills`, project `.opencode/skills`, then explicit config entries. [skills](https://opencode.ai/docs/skills)
- Frontmatter: `name`, `description` (needed for the skill to be advertised), `disable-model-invocation`, `metadata.opencode/autoinvoke`. [skills](https://opencode.ai/docs/skills)

### MCP

- In `opencode.json(c)` under `mcp.servers.<name>`. The docs say V2 does not put server names directly under `mcp`. Fields: `type` (`local` or `remote`), `command` (**an array** that holds the executable and its arguments), `url`, `environment`, `headers`, `oauth`, `disabled`, `timeout`. `{env:NAME}` substitution. [MCP servers](https://opencode.ai/docs/mcp-servers)
- A higher-precedence config replaces the whole same-named server object. [MCP servers](https://opencode.ai/docs/mcp-servers)
- Config files, lowest first: `~/.config/opencode/opencode.json(c)`, project `opencode.json(c)` (farthest to closest), `.opencode/opencode.json(c)`, system (`/etc/opencode` on Linux), then managed prefs (macOS). [config](https://opencode.ai/docs/config)
- The docs do not say that OpenCode reads `.mcp.json`. [MCP servers](https://opencode.ai/docs/mcp-servers)

### Hooks

- There is no hooks config file. Hooks are TypeScript plugin code: `ctx.tool.hook("execute.before" | "execute.after")`, `ctx.shell.hook("create.before")`, `ctx.permission.hook("evaluate")`, and session hooks (`prompt`, `context`, `compaction`, and others). [plugin server](https://opencode.ai/docs/build/plugins/server)
- Plugins come from `.opencode/plugins/`, `~/.config/opencode/plugins/`, or the `plugins` array in config. [plugins](https://opencode.ai/docs/plugins)
- The docs do not mention compatibility with Claude Code hooks. [plugins](https://opencode.ai/docs/plugins), [plugin server](https://opencode.ai/docs/build/plugins/server)

## Where the formats are the same

- **Skills:** all four use `<name>/SKILL.md` with YAML `name` and `description`. A skill that uses only those two fields is portable. Extra fields are specific to each harness (Claude Code ignores unknown fields, per its docs).
- **`.agents/skills`** is read by Codex, `agy`, and OpenCode. Claude Code does not list it.
- **`~/.claude/skills`** is read by Claude Code and OpenCode.
- **`AGENTS.md`** is read by all four. In Claude Code, it is read by default only when no `CLAUDE.md` exists.
- **MCP:** Claude Code and `agy` both use JSON `mcpServers` with `command`, `args`, and `env`. The remote URL key differs (`url` in Claude Code, `serverUrl` or `url` in `agy`).
- **Hooks:** Claude Code and Codex share the `Event -> [{matcher, hooks:[{type:"command", command}]}]` shape and many event names (`PreToolUse`, `PostToolUse`, `SessionStart`, `Stop`, `UserPromptSubmit`, `SubagentStop`).

## Where they differ

- **Instruction names:** `CLAUDE.md` (Claude Code), `AGENTS.override.md` and `AGENTS.md` (Codex), `GEMINI.md` and `AGENTS.md` (`agy`), `AGENTS.md` with a `CLAUDE.md` fallback (OpenCode).
- **Directory walk:** Claude Code and OpenCode load files up from the cwd and load subdirectory files lazily. Codex walks from the repo root down to the cwd. `agy` walks up to the repo root and never looks below the workspace.
- **MCP format:** there are three formats. JSON `mcpServers` (Claude Code, `agy`), TOML `mcp_servers` (Codex), and JSON `mcp.servers` with an array `command` (OpenCode). The file names also differ: `.mcp.json`, `config.toml`, `mcp_config.json`, `opencode.json`.
- **Hooks:** `agy` nests events under named hooks and uses its own tool names. OpenCode has code-only hooks. Codex adds hash-based trust. Claude Code alone supports `http`, `prompt`, and `agent` handlers.
- **User home:** `~/.claude`, `~/.codex` (and `~/.agents` for skills), `~/.gemini/config`, `~/.config/opencode`.

## Implications for the sprawl problem

- One shared skills folder can serve every harness with symlinks or config. Put skills in `~/.agents/skills` (Codex and OpenCode read it), add `~/.gemini/config/skills.json` `entries` for `agy`, and symlink it into `~/.claude/skills` for Claude Code. Codex documents symlink support. Symlink support in the other harnesses is unconfirmed.
- One `AGENTS.md` reaches all four. Claude Code needs either no `CLAUDE.md`, a `CLAUDE.md` that imports `@AGENTS.md`, or the `claude-md-and-agents-md` setting.
- MCP and hooks cannot be shared as files. A tool like Reticle would need to generate three MCP formats and three hook formats (plus OpenCode plugin code) from one source.
