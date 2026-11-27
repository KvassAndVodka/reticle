# Provider terms for driving Claude Code, Codex, and OpenCode

Research for [issue #10](https://github.com/KvassAndVodka/reticle/issues/10). Checked 2026-11-27 against the live provider pages listed below. This is a reading of public terms, not legal advice.

## Answer

- **Claude Code.** Reticle may start the unmodified `claude` binary and let the user sign in with their own Claude subscription through Anthropic's own flow ([S1](https://code.claude.com/docs/en/legal-and-compliance)). Reticle must **not** offer Claude.ai login itself, must not collect or store Claude.ai tokens, and must not use subscription login if it is built on the **Agent SDK**. For the Agent SDK, Anthropic requires an API key ([S1](https://code.claude.com/docs/en/legal-and-compliance), [S2](https://code.claude.com/docs/en/agent-sdk/overview)). An API key is always allowed.
- **Codex.** Codex supports ChatGPT sign-in and API key sign-in ([S5](https://learn.chatgpt.com/docs/auth)). OpenAI recommends an API key for automation ([S5](https://learn.chatgpt.com/docs/auth)). OpenAI documents app-server for "a deep integration inside your own product" ([S6](https://learn.chatgpt.com/docs/app-server)). If Reticle uses ChatGPT plan credentials through its own sign-in, the Sign in with ChatGPT terms apply. They allow this for one user's own local runtime, with conditions ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)).
- **OpenCode.** OpenCode is MIT-licensed software ([S11](https://github.com/anomalyco/opencode)) and has no usage terms of its own for a third-party driver. The terms of the model provider that the user connects apply. Their own paid services (Zen, Go) use API keys and accept other clients ([S12](https://opencode.ai/docs/zen), [S13](https://opencode.ai/docs/go)). Do **not** use OpenCode with a Claude Pro/Max/Ultra login: Anthropic forbids routing those credentials through third-party products ([S1](https://code.claude.com/docs/en/legal-and-compliance)).

## Sources

| # | Source | Kind |
|---|---|---|
| S1 | [Claude Code: Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) | Official docs (terms summary) |
| S2 | [Claude Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview) | Official docs |
| S3 | [Run Claude Code programmatically (headless)](https://code.claude.com/docs/en/headless) | Official docs |
| S4 | [Anthropic Consumer Terms of Service](https://www.anthropic.com/legal/consumer-terms) | Terms (primary) |
| S5 | [Codex authentication](https://learn.chatgpt.com/docs/auth) (redirected from developers.openai.com/codex/auth) | Official docs |
| S6 | [Codex app-server](https://learn.chatgpt.com/docs/app-server) | Official docs |
| S7 | [OpenAI Terms of Use](https://openai.com/policies/row-terms-of-use/) | Terms (primary) |
| S8 | [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/) (effective 2026-11-04) | Terms (primary) |
| S9 | [OpenAI Service Terms](https://openai.com/policies/service-terms/) | Terms (primary) |
| S10 | [openai/codex repository](https://github.com/openai/codex) (license Apache-2.0, from the GitHub API) | Official repo |
| S11 | [anomalyco/opencode repository](https://github.com/anomalyco/opencode) (`sst/opencode` redirects here; license MIT, from the GitHub API) | Official repo |
| S12 | [OpenCode Zen](https://opencode.ai/docs/zen) | Official docs |
| S13 | [OpenCode Go](https://opencode.ai/docs/go) | Official docs |
| S14 | [OpenCode providers](https://opencode.ai/docs/providers) | Official docs |
| S15 | [OpenCode intro](https://opencode.ai/docs/) | Official docs |
| S16 | [Claude Code: Common workflows](https://code.claude.com/docs/en/common-workflows) | Official docs |

## Claude Code (Anthropic)

### What the terms say

- **Which terms apply.** Commercial Terms for Team, Enterprise, and API users. Consumer Terms for Free, Pro, Max, and Ultra users ([S1](https://code.claude.com/docs/en/legal-and-compliance)).
- **OAuth (subscription) login.** "OAuth authentication is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications." ([S1](https://code.claude.com/docs/en/legal-and-compliance))
- **Third-party developers.** Developers "including those using the Agent SDK, should use API key authentication". "Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users." "developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow." ([S1](https://code.claude.com/docs/en/legal-and-compliance))
- **The carve-out that matters for Reticle.** The rule does not "prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code" ([S1](https://code.claude.com/docs/en/legal-and-compliance)).
- **Products that run Claude Code.** Running Claude Code in your product requires the Commercial Terms and: "The Claude Code binary must not be modified", no removing or disabling of its built-in authentication methods, and "Each end user must authenticate with their own Anthropic API key, Claude subscription plan credentials, or 3P inference provider credential" ([S1](https://code.claude.com/docs/en/legal-and-compliance)).
- **Agent SDK note.** "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK." ([S2](https://code.claude.com/docs/en/agent-sdk/overview)) The SDK is under the Commercial Terms ([S2](https://code.claude.com/docs/en/agent-sdk/overview)).
- **Usage limits.** "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK." ([S1](https://code.claude.com/docs/en/legal-and-compliance))
- **Automation in the Consumer Terms.** Section 3, item 7 forbids access "through automated or non-human means, whether through a bot, script, or otherwise", "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it" ([S4](https://www.anthropic.com/legal/consumer-terms)).
- **Enforcement.** "Anthropic reserves the right to take measures to enforce these restrictions and may do so without prior notice." ([S1](https://code.claude.com/docs/en/legal-and-compliance))
- **Branding.** Products may say they run Claude Code in plain text, but may not use the Claude Code name or logo in their own product name or logo ([S1](https://code.claude.com/docs/en/legal-and-compliance)).

### Per-question answers

| Question | Subscription login | API key |
|---|---|---|
| Sign-in | **Yes, with conditions.** The user signs in inside the unmodified `claude` binary through Anthropic's flow. Reticle never shows its own Claude.ai login and never reads or stores the tokens ([S1](https://code.claude.com/docs/en/legal-and-compliance)). **Not** if Reticle drives Claude through the Agent SDK ([S2](https://code.claude.com/docs/en/agent-sdk/overview)). | **Yes.** Recommended for developers ([S1](https://code.claude.com/docs/en/legal-and-compliance)). `--bare` mode uses only `ANTHROPIC_API_KEY` and never reads OAuth credentials ([S3](https://code.claude.com/docs/en/headless)). |
| Start Sessions | Yes, under the carve-out above. Whether Reticle sending prompts by script (for example `claude -p`) to a subscription login counts as "explicitly permitted" automation under Consumer Terms item 7 is **unconfirmed** ([S4](https://www.anthropic.com/legal/consumer-terms)). | Yes. |
| Parallel Sessions | Anthropic documents parallel sessions with worktrees ([S16](https://code.claude.com/docs/en/common-workflows)). No numeric limit in the terms. Limits assume "ordinary, individual usage" ([S1](https://code.claude.com/docs/en/legal-and-compliance)). Where that line falls is **unconfirmed**. | No term limits it. API rate limits apply. |
| Pass output between Sessions | No term mentions it. **Unconfirmed.** | No term mentions it. **Unconfirmed**, no rule found against it. |

## Codex (OpenAI)

### What the terms say

- **Sign-in methods.** "Sign in with ChatGPT for subscription access" and "Sign in with an API key for usage-based access". The CLI supports both for local work ([S5](https://learn.chatgpt.com/docs/auth)).
- **Automation.** "Use API key authentication for programmatic Codex CLI workflows, such as CI/CD jobs." "API keys are still the recommended default for automation." ([S5](https://learn.chatgpt.com/docs/auth))
- **Credential storage.** Codex keeps login details in `~/.codex/auth.json` or the OS credential store, and "treat `~/.codex/auth.json` like a password" ([S5](https://learn.chatgpt.com/docs/auth)).
- **Integration surface.** "Codex app-server is the interface Codex uses to power rich clients". "Use it when you want a deep integration inside your own product". Clients should "Use `clientInfo.name` to identify your client". Enterprise integrations should contact OpenAI ([S6](https://learn.chatgpt.com/docs/app-server)). Threads are first-class (`thread/start`) ([S6](https://learn.chatgpt.com/docs/app-server)).
- **OpenAI Terms of Use.** You may not "Automatically or programmatically extract data or Output", may not "share your account credentials", and may not "circumvent any rate limits or restrictions" ([S7](https://openai.com/policies/row-terms-of-use/)).
- **Sign in with ChatGPT (SIWC) Terms, ChatGPT Plan scope (section 3.1).** Requests must come from "the user's local runtime or a remote runtime that only that user controls". Background use needs "express consent". "Use the user's plan only for the application they connected." "Do not provide general-purpose API access for other tools or unrelated requests." Prohibited: "Creating multiple accounts, splitting usage, rotating accounts, or otherwise bypassing usage limits", sharing or pooling plan usage or tokens, and "Using one user's subscription to fulfill another user's requests." "Users must be able to use their ChatGPT plan through SIWC without paying you" ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)).
- **Token storage under SIWC.** "Do not ask users for their ChatGPT passwords or session cookies". "Any persistent storage of Authentication Tokens must be local and under the user's control" ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)).
- **Agents.** The user is "responsible for actions they take and content they share on your behalf" ([S9](https://openai.com/policies/service-terms/)).
- **License.** Codex CLI is Apache-2.0 ([S10](https://github.com/openai/codex)).

### Per-question answers

| Question | ChatGPT sign-in | API key |
|---|---|---|
| Sign-in | **Yes.** Either the user signs in inside the Codex CLI, or Reticle uses SIWC under the SIWC terms ([S5](https://learn.chatgpt.com/docs/auth), [S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)). Whether the SIWC terms also bind an app that only starts the unmodified Codex CLI (with the CLI's own login) is **unconfirmed**. | **Yes.** Recommended for automation ([S5](https://learn.chatgpt.com/docs/auth)). |
| Start Sessions | Yes, through app-server ([S6](https://learn.chatgpt.com/docs/app-server)), with requests that come from the user's activity or consented automation ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)). | Yes. |
| Parallel Sessions | No term forbids several threads for one user. Plan usage limits apply, and splitting or rotating accounts is forbidden ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)). A specific concurrency limit is **unconfirmed**. | No term limits it. API rate limits apply. |
| Pass output between Sessions | Allowed within the same user's work in Reticle, if read literally ("the application they connected") ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)). Not stated outright: **unconfirmed**. Do not expose the plan as a general API for other tools ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)). | No term mentions it. **Unconfirmed**, no rule found against it. |

## OpenCode

### What the terms say

- **What it is.** "OpenCode is an open source coding agent" with a terminal, desktop, and web interface ([S15](https://opencode.ai/docs/)). MIT license ([S11](https://github.com/anomalyco/opencode)). No OpenCode usage terms that limit third-party drivers were found.
- **Providers.** The user connects a provider with `/connect` and its credentials ([S14](https://opencode.ai/docs/providers)). OpenCode lets a user "Use a ChatGPT Plus or Pro plan instead of an OpenAI API key" through "Sign in with ChatGPT" ([S14](https://opencode.ai/docs/providers)). The providers page has no Anthropic subscription section ([S14](https://opencode.ai/docs/providers)).
- **Zen.** Pay per request with an API key, "to use them with OpenCode or another coding agent". "Free-tier chat models require OpenCode" ([S12](https://opencode.ai/docs/zen)).
- **Go.** Subscription with an API key. "OpenCode Go is designed for OpenCode and other coding agents that produce similar types of requests." "Traffic is monitored for abuse that degrades the experience for other users." ([S13](https://opencode.ai/docs/go))

### Per-question answers

| Question | Answer |
|---|---|
| Sign-in | API keys for any provider: yes. ChatGPT plan inside OpenCode: OpenCode supports it ([S14](https://opencode.ai/docs/providers)). OpenAI's SIWC rules then apply to OpenCode ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)). Whether OpenCode has OpenAI approval is **unconfirmed** (the SIWC terms describe no approval step). Claude Pro/Max/Ultra login through OpenCode: **no**, because OpenCode is a third-party product, not the Claude Code binary ([S1](https://code.claude.com/docs/en/legal-and-compliance)). |
| Start Sessions | Yes. MIT license, no terms against it ([S11](https://github.com/anomalyco/opencode)). The connected provider's terms apply. Zen free-tier models "require OpenCode" ([S12](https://opencode.ai/docs/zen)). Whether Reticle driving OpenCode still counts as "OpenCode" for this rule is **unconfirmed**. |
| Parallel Sessions | No OpenCode term limits it. Go does not state a concurrency limit, but monitors abuse ([S13](https://opencode.ai/docs/go)). Provider limits apply. |
| Pass output between Sessions | No term mentions it. **Unconfirmed**, no rule found against it. |

## Open source and self-hosted by other people

- **Anthropic.** Each end user must use their own API key, subscription, or cloud credential. Products "may not pay for, resell, or intermediate Claude usage on their end users' behalf" ([S1](https://code.claude.com/docs/en/legal-and-compliance)). The Consumer Terms forbid sharing "Account login information, Anthropic API key, or Account credentials" ([S4](https://www.anthropic.com/legal/consumer-terms)). So each self-hosted copy must use that user's own credentials. No rule says open source changes this. The Commercial Terms requirement for products that run Claude Code ([S1](https://code.claude.com/docs/en/legal-and-compliance)): whether it binds a free open-source project, or each person who runs it, is **unconfirmed**.
- **OpenAI.** SIWC terms bind "an application you develop or maintain" ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)). Requests must come from a runtime "that only that user controls", and one user's plan must not serve another user's requests ([S8](https://openai.com/policies/sign-in-with-chatgpt-terms/)). A self-hosted, single-user install fits this. A shared, multi-user install does not. Credential sharing is forbidden ([S7](https://openai.com/policies/row-terms-of-use/)).
- **OpenCode.** MIT allows redistribution ([S11](https://github.com/anomalyco/opencode)). The provider rules above still apply to each user.
- **Branding.** Do not use "Claude Code" in Reticle's name or logo ([S1](https://code.claude.com/docs/en/legal-and-compliance), [S2](https://code.claude.com/docs/en/agent-sdk/overview)).

## Design consequences for Reticle

1. Drive the **unmodified CLI binaries** (`claude`, `codex`, `opencode`). Let each user sign in inside each harness. Do not build a Reticle login screen for Claude.ai.
2. Do not read, copy, or store `~/.claude` or `~/.codex/auth.json` tokens.
3. If Reticle uses the Claude **Agent SDK**, require an Anthropic API key (or Bedrock, Vertex, Foundry).
4. Support API keys for every harness. They are the provider-recommended path for automation.
5. Keep Reticle single-user per install. Never pool or share one user's plan.
6. Never configure OpenCode with an Anthropic subscription login.

## Unconfirmed

- Whether scripted prompts to Claude Code on a subscription login count as "explicitly permitted" automation under Consumer Terms item 7.
- Where "ordinary, individual usage" ends for parallel Claude Sessions.
- Whether the SIWC terms bind an app that only starts the unmodified Codex CLI with the CLI's own login.
- A specific concurrency limit for Codex on a ChatGPT plan.
- Whether OpenCode has OpenAI approval for its ChatGPT sign-in. The SIWC terms describe no approval step.
- Whether Zen free-tier models "require OpenCode" still holds when Reticle drives OpenCode.
- Passing output between Sessions: no source mentions it for any harness.
- Whether the Commercial Terms requirement binds a free open-source project or each person who runs it.
- Codex app-server login methods (`account/login/*`): the fetched page was cut before that section.
