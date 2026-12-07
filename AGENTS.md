# AGENTS.md

## Agent skills

### Issue tracker

Issues live in GitHub Issues for KvassAndVodka/reticle, through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Working with the maintainer

The maintainer is learning by building. Ask before writing core logic (ACP client, Session state machine, git worktree manager, `~/.agents` symlinker) so they can hand-write it first; focus agent edits on scaffolding, boilerplate, tests, and code review. Keep diffs small and explain each change before committing. On non-trivial design or coding issues, include a short `## Resources` section with targeted reading to guide decisions.
