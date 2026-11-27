# Antigravity (`agy`) terms of service: limits for third-party frontends

Research for [issue #2](https://github.com/KvassAndVodka/reticle/issues/2). Checked 2026-11-27 against `agy` 1.5.17 on the local machine.

## Answer

On a **consumer plan** (Google sign-in, `auth.type: oauth-personal`), Google's own FAQ says that wrapping `agy` inside a third-party application is "not supported under consumer plans". The Antigravity terms call third-party access a breach that can lead to account suspension. So Reticle must **not** drive `agy` with a consumer login. The safe path is a **Gemini API key** (`gemini-api-key`) or **Gemini Enterprise / Google Cloud** (`agent-platform`, `oauth-business`, ADC). Google's FAQ names these as the recommended options for third-party coding agents. Those plans fall under the Gemini API terms or the Google Cloud terms, not the Antigravity consumer terms.

## Sources

| # | Source | Kind |
|---|---|---|
| S1 | [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) | Terms (primary) |
| S2 | [Antigravity FAQ](https://antigravity.google/docs/faq/) | Official docs |
| S3 | [Authenticate (install)](https://antigravity.google/docs/install/) | Official docs |
| S4 | [Other editors (ACP)](https://antigravity.google/docs/ide/extensions/acp/) | Official docs |
| S5 | [Model quotas (/usage)](https://antigravity.google/docs/cli/commands/usage/) | Official docs |
| S6 | [Status line](https://antigravity.google/docs/cli/statusline/) | Official docs |
| S7 | [Plans](https://antigravity.google/docs/plans/) | Official docs |
| S8 | [Enterprise](https://antigravity.google/docs/enterprise/) | Official docs |
| S9 | [Google Workspace accounts](https://antigravity.google/docs/workspace/) | Official docs |
| S10 | [CLI commands reference](https://antigravity.google/docs/cli/reference/) | Official docs |
| S11 | [Gemini API Additional Terms of Service](https://aistudio.google.com/docs/terms) (effective 2026-03-23) | Terms (primary) |
| S12 | [Gemini CLI terms and privacy doc](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md) | Official repo |
| S13 | [gemini-cli discussion #20632](https://github.com/google-gemini/gemini-cli/discussions/20632), maintainer post 2026-02-27 | Official repo, maintainer |
| S14 | Local CLI: `agy --help`, `agy acp --help`, `agy changelog` (version 1.5.17) | CLI help |
| S15 | [Antigravity CLI repo](https://github.com/google-antigravity/antigravity-cli) | Official repo |

Forum replies on discuss.ai.google.dev (for example [thread 190447](https://discuss.ai.google.dev/t/can-a-third-party-desktop-app-run-the-official-antigravity-cli-with-the-user-s-own-google-ai-pro-ultra-subscription/190447) and [thread 200200](https://discuss.ai.google.dev/t/an-acp-service-compliance-question/200200)) agree with the FAQ. But the posters have no Google staff badge, so this document does not use them as evidence.

## What the terms say

- **Which terms apply.** Consumer use is under the Google Terms of Service, the Antigravity Additional Terms, and the Privacy Policy ([S1](https://antigravity.google/terms)). Access through Gemini Enterprise (Google Cloud) or with an API key in Gemini for business is under your administrator's terms instead ([S1](https://antigravity.google/terms)). Personal accounts use the Antigravity terms. Pay As You Go usage "is covered by the Google Cloud Terms of Service" ([S9](https://antigravity.google/docs/workspace/)). Enterprise sessions run under the Google Cloud Terms of Service ([S8](https://antigravity.google/docs/enterprise/)).
- **Section 6 (prohibited conduct).** "Using third party software, tools, or services to access the Service (e.g. using OpenClaw with Antigravity OAuth)" "is a breach of this Agreement" and "may be grounds for suspension or termination of your Antigravity and/or Gemini CLI accounts" ([S1](https://antigravity.google/terms)).
- **FAQ on third-party tools.** "Using third-party software, tools, or services to access Antigravity is a violation of our Terms of Service." "To use a third-party coding agent with Gemini, we recommend using a Gemini Enterprise or Google AI Studio API key." ([S2](https://antigravity.google/docs/faq/))
- **FAQ on headless mode.** "Antigravity CLI headless mode (`agy -p`) is intended for direct scripting and CI workflows." "Wrapping `agy` inside third-party coding agents or applications, or automating account rotation ... is not supported under consumer plans." ([S2](https://antigravity.google/docs/faq/))
- **Section 4 (AI agents).** The user is "solely responsible for" the actions and tasks that an AI agent performs ([S1](https://antigravity.google/terms)).
- **Gemini CLI precedent.** Using third-party software "to harvest or piggyback on Gemini CLI's OAuth authentication" "to access our backend services is a direct violation" ([S13](https://github.com/google-gemini/gemini-cli/discussions/20632)). Reinstatement requires acknowledging "that bypassing system measures or circumventing usage limits is prohibited" ([S13](https://github.com/google-gemini/gemini-cli/discussions/20632)).
- **API key terms.** The Gemini API terms do not restrict which client software calls the API. They refer to developers making "API Clients available to users", and require Paid Services for users in the EEA, Switzerland, or the UK ([S11](https://aistudio.google.com/docs/terms)). They also say the Services are "for developers building with Google AI models for professional or business purposes, not for consumer use" ([S11](https://aistudio.google.com/docs/terms)). Unpaid Services data can be used by Google to improve products ([S11](https://aistudio.google.com/docs/terms)).

## Per-plan answers

Plans: **Consumer** = `oauth-personal` (Free, Plus, Pro, Ultra). **API key** = `gemini-api-key` (Google AI Studio key). **Cloud** = `agent-platform` (Gemini Enterprise API key or ADC, which is the Vertex AI path), `oauth-business`, or `AGY_ADC_AUTH` ([S3](https://antigravity.google/docs/install/)).

### 1. Can Reticle start and drive `agy` Sessions?

| Plan | Answer |
|---|---|
| Consumer | **No.** The FAQ says that wrapping `agy` inside third-party applications "is not supported under consumer plans", and Section 6 makes third-party access a breach ([S2](https://antigravity.google/docs/faq/), [S1](https://antigravity.google/terms)). |
| API key | **Yes (as recommended by Google).** The FAQ recommends an AI Studio API key for third-party coding agents ([S2](https://antigravity.google/docs/faq/)). The Gemini API terms allow API Clients, with the conditions above ([S11](https://aistudio.google.com/docs/terms)). |
| Cloud | **Yes (as recommended by Google).** The FAQ recommends Gemini Enterprise ([S2](https://antigravity.google/docs/faq/)). The Google Cloud terms apply ([S8](https://antigravity.google/docs/enterprise/)). Specific Google Cloud clauses: **unconfirmed** (not read). |

Technical means (all plans): `agy -p` with `--output-format json|stream-json`, `--input-format stream-json` to keep one conversation open, and `agy acp` as a JSON-RPC stdio server ([S14](#sources), [S4](https://antigravity.google/docs/ide/extensions/acp/), [S10](https://antigravity.google/docs/cli/reference/)).

The ACP page lists editors (Zed, JetBrains IDEs, Android Studio, Xcode, and VS Code through a community extension) and does not mention terms ([S4](https://antigravity.google/docs/ide/extensions/acp/)). That an editor-style ACP client is allowed on a consumer login is **unconfirmed** by any primary source. Reticle drives Sessions for the user, which is closer to "wrapping `agy` inside ... applications" than to an editor chat panel.

### 2. Can Reticle run several Sessions in parallel?

| Plan | Answer |
|---|---|
| Consumer | Not applicable, because Reticle must not drive `agy` on this plan (item 1). |
| API key / Cloud | No term that limits parallel Sessions was found. **Unconfirmed** that no limit exists. API rate limits still apply. |

Technical: `agy acp` "supports loading, resuming, listing, and closing sessions", and `--process-per-session` serves each session from its own worker process ([S4](https://antigravity.google/docs/ide/extensions/acp/)). The changelog mentions file locks "held by concurrent CLI processes" on the history database, so several CLI processes at once is an expected case ([S14](#sources)). `agy` has its own parallel features (`/swarm`, `run_workflow`) ([S14](#sources)). The Plans page does not mention concurrency limits ([S7](https://antigravity.google/docs/plans/)).

### 3. Can Reticle pass output from one Session to another?

No primary source mentions this. **Unconfirmed** for every plan. No term was found that forbids it on API key or Cloud plans. On consumer plans the question does not arise, because Reticle must not drive Sessions (item 1). `agy` does this itself between its own subagents and swarm workers ([S14](#sources)).

### 4. Can Reticle read usage or quota data?

| Plan | Answer |
|---|---|
| Consumer | Quota exists per model group, with "a weekly limit and a five-hour limit" ([S5](https://antigravity.google/docs/cli/commands/usage/)), but Reticle must not drive `agy` on this plan (item 1). Whether a third-party app may only read quota (for example `agy -p "/usage"`) is **unconfirmed**. |
| API key | `/usage`, `/quota`, and `/credits` have no account quota for a `GEMINI_API_KEY` and point to the key's usage in AI Studio ([S14](#sources) changelog). Per-run token usage is available in the JSON output (below). |
| Cloud | **Unconfirmed.** Enterprise first-party models draw from "pooled edition seat credits" ([S8](https://antigravity.google/docs/enterprise/)). No doc found on how to read them from the CLI. |

Technical: `agy -p "/usage"` (also `/quota`, `/credits`) gives tab-separated or JSON output "without starting an agent turn, spending quota, or leaving a conversation behind" ([S14](#sources) changelog). The JSON output of `-p` has a usage object with token counts, including `cache_read_tokens` ([S14](#sources) changelog). A custom `statusLine` command gets `quota` (`remaining_fraction` or `remaining_amount`, `reset_time`, `reset_in_seconds`), `context_window` token counts, and an estimated `cost` ([S6](https://antigravity.google/docs/cli/statusline/)). Print mode does not start the status line command ([S14](#sources) changelog).

### 5. How can Reticle make sure that `agy` uses the correct credentials?

- **Selection.** `auth.type` in the settings JSON picks `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`; the last two Google Cloud types need `gcp.project` and `gcp.location` ([S3](https://antigravity.google/docs/install/)).
- **API key.** Set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and export `GEMINI_API_KEY`. "Only setting a GEMINI_API_KEY environment variable on its own has no effect." ([S3](https://antigravity.google/docs/install/)) The CLI checks only that the key is not empty at startup, so a bad key fails on the first conversation ([S3](https://antigravity.google/docs/install/)).
- **ADC (Cloud).** `AGY_ADC_AUTH=true`, with optional `GOOGLE_CLOUD_QUOTA_PROJECT` and `GOOGLE_CLOUD_LOCATION` ([S3](https://antigravity.google/docs/install/)).
- **Danger: silent fallback to the consumer login.** "The CLI authenticates via the system keyring, falling back to Google Sign-In if no active session exists." ([S15](https://github.com/google-antigravity/antigravity-cli)) `agy acp` "uses the credentials you cached with an interactive `agy` session" ([S4](https://antigravity.google/docs/ide/extensions/acp/)). If Reticle does not force an API key or Cloud mode, `agy` can use the user's consumer login from the keyring, which is the case that Section 6 forbids.
- **Per-session settings.** `agy --settings` takes "a JSON object of settings.json keys, inline or as a file path" for "this session only, never saved" ([S14](#sources)). `agy acp` has `--app-data-dir` and `--gemini-dir` to use a separate data directory ([S14](#sources)). That `--settings` accepts `modelProvider` or `auth.type`, and that a separate `--app-data-dir` stops the keyring fallback, are both **unconfirmed** (not tested).
- **Check.** No documented command prints the active auth type in a machine-readable form. **Unconfirmed.** `agy -p "/usage"` with an API key explains that the key has no account quota ([S14](#sources) changelog), which could serve as an indirect check (not tested).

## Unconfirmed

1. Whether an ACP client like Reticle (as opposed to an editor chat panel) is allowed on a consumer login. No primary source.
2. The specific Google Cloud Terms of Service clauses for the Cloud plan (not read).
3. That API key and Cloud plans have no limit on parallel Sessions.
4. Whether passing output between Sessions is addressed by any term, on any plan.
5. Whether a third-party app may read quota only (`agy -p "/usage"`) on a consumer login.
6. How to read Gemini Enterprise seat-credit usage from the CLI.
7. Whether `--settings` accepts `modelProvider` and `auth.type`.
8. Whether a separate `--app-data-dir` or `--gemini-dir` stops the fallback to the keyring login.
9. A machine-readable way to print the active auth type.
