---
type: guide
---
# MultiAgentMCP

[日本語（詳細仕様）](README.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md)

A local **stdio MCP server** for delegating tasks to Codex CLI, Claude Code, Google Antigravity CLI (`agy`), or a configured OpenAI-compatible text API. The parent chooses a user-approved model and effort for each task. Model identifiers are discovered at runtime, not hard-coded.

This is an independent project, not an official OpenAI, Anthropic, or Google product. Use the official CLIs, your own authentication, and comply with each service's terms and usage limits.

## Safety first

**Omitting `permission` means `full-access`.** A full-access child runs with your OS user's access to files, credentials, and networking. Its `cwd` is not a security boundary. Use it only for trusted tasks.

- `read-only` / `workspace-write`: provider-native restrictions, not a sandbox around the CLI itself.
- `isolation: "brokered"`: Windows-only inference/credential separation with MXC execution. Requires an explicit restricted permission. No fallback to unrestricted execution.
- Antigravity CLI (`agy`) supports `full-access` and `read-only` only. See [Antigravity CLI](#antigravity-cli-agy).
- macOS/Linux do not expose brokered execution or restricted Claude execution. Standalone isolated code tools are available there only when Docker is explicitly configured.
- Models and efforts require local user approval. No automatic model substitution or generation retry.
- Shared concurrency is limited to three runs using the same `dataDir` on one machine. It is not a billing cap or a security boundary against a malicious full-access child.

See [SECURITY.md](SECURITY.md) for the complete trust model and limitations.

## Install by asking your agent

Give a coding agent with local terminal access this repository's URL and ask:

> Install this MCP from this repository. Follow the README, clone it into a persistent user-writable directory, install dependencies, verify the MCP connection, and register it with my installed Codex / Claude Code / OpenCode hosts. Preserve my existing settings and model approvals.
>
> https://github.com/mofu1224/MultiAgentMCP

You can specify a directory or a single host, such as “Codex only.” **The clone itself is the installation; no separate release archive is needed.** Login and model/effort approval remain user decisions, not automatic blanket approval.

### Instructions for the installing agent

1. Check the OS, Git, Node.js **24+**, npm, and requested host CLIs. Follow the user's scope and permissions; do not elevate privileges or install missing tools without authorization.
2. Clone the repository URL supplied in the request into a persistent writable directory. Do not overwrite unrelated folders, local edits, credentials, or existing settings.
3. In the clone, run these commands in order. Do not register the MCP if verification fails:

   ```sh
   npm ci --ignore-scripts
   npm test
   npm run check:release
   npm run verify:install -- .
   ```

4. Preview registration with `node src/register-hosts.mjs --dry-run`, then register with `node src/register-hosts.mjs`. Both accept `--host codex`, `--host claude`, or `--host opencode` to limit the target. Without a target, use the installed supported hosts; missing CLIs are skipped. Change only the `multi-agent` entry.
5. Preserve local settings, approvals, and authentication. Use `node src/select-models.mjs --show` to inspect candidates; use the interactive selector only with the user's model/effort choices. Initially, no models are approved. Never copy credentials or automatically approve every model.
6. Report the clone directory, version, registered hosts, verification results, and any remaining login/approval steps. Reconnect only this MCP where possible; do not force-close unrelated sessions or run a generation test without permission.

## Requirements and manual setup

- Node.js **24 or newer**.
- At least one supported official CLI, installed and authenticated according to its vendor's instructions.
- For Windows restricted execution: an MXC-capable OS and compatible Codex CLI.
- A writable installation directory for local settings and state.

After `git clone`, from the clone directory:

```sh
npm ci --ignore-scripts
npm test
npm run check:release
npm run verify:install -- .
node src/select-models.mjs
node src/register-hosts.mjs
```

The model selector writes `allowlist.json`. **No models are initially approved.** Registration updates the `multi-agent` entry in installed Codex, Claude Code, and OpenCode hosts; missing host CLIs are skipped. Reconnect the host afterward. VS Code registration is opt-in with `--vscode`.

Windows users can use `select-models.cmd` and `register-hosts.cmd`; macOS users can use the corresponding `.command` launchers.

Use `node src/select-models.mjs --show` to inspect approvals without saving. In interactive mode, entering `1,3-4` replaces the selection for the provider's visible models. Press Enter to keep the current selection; Enter also preserves existing effort settings at the next prompt.

Alternatively, configure your MCP host manually with:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/MultiAgentMCP/src/server.mjs"]
}
```

Use the actual installation path. Registration must be refreshed if the installation or Node executable moves. `npm start` starts the stdio server, not an interactive application.

## Delegation workflow

1. Call `list_providers`, `get_policy`, and `list_models`.
2. Select a returned, approved model and an `allowedEfforts` value. Effort is required when the model supports it.
3. Call `start_agent` with `provider`, `model`, `effort`, `cwd`, and `task`; specify restricted permissions when appropriate.
4. Wait using `wait_agents` with `job_ids`, then retrieve the final result with `get_agent`. Use `wait_for: "all"` and `include_results: true` to collect several children in one call. On timeout, `jobs[].activity` shows what each child is doing.
5. Verify artifacts and tests, then call `close_conversation`.

Native full-access conversations use one persistent CLI process per conversation and send only new input on continuation. Restricted and brokered conversations explicitly replay in-memory history. Idle processes may be evicted. Conversations survive a child crash, an eviction, or a server restart only when started with `persist: true` (see below).

| Tools | Purpose |
|---|---|
| `list_providers`, `list_models`, `get_policy` | Capabilities, approved models, effective policy |
| `get_usage_limits` | Remaining plan limits per provider, without model generation (Codex and Claude logins) |
| `start_agent`, `get_agent`, `list_agents`, `wait_agents` | Background jobs and final results |
| `send_agent_message`, `cancel_agent`, `close_conversation` | Continue, cancel, and close |
| `steer_agent` | Add instructions to a running turn without interrupting it |
| `answer_agent` | Answer or decline a child's question and continue the same job |
| `fork_conversation` | Branch a conversation at its current point |
| `list_agent_commands`, `run_agent_command` | Run the child harness's own commands (compact, review, context, skills, ...) |
| `run_agent`, `run_agents_parallel` | Synchronous execution |
| `run_brokered_agent` | Windows-only brokered delegation |
| `sandbox_status`, `run_isolated_code` | Platform-dependent isolated JavaScript |
| `get_run`, `usage_summary` | Local execution metadata |

Results omit progress and execution details by default. Use `include_events: true` on `get_agent` for diagnostics, and `include_details: true` for execution metadata. Failed results carry `errorKind` (for example `usage_limit`, `auth`, `context_full`) and, when known, `retryAt`. Parallel calls return a result or error per input, preserving other results when one submission fails.

### Questions and image attachments

Both features are available for full-access Codex and Claude Code sessions.

- Start with `interactive: true` to handle `request_user_input` or `AskUserQuestion`. `wait_agents` returns `inputRequests` even with `wait_for: "all"`. Synchronous calls return early with `inputRequest`; other parallel jobs keep running. Look for `needsInput` in `list_agents` and retrieve the current request with `get_agent`.
- Call `answer_agent` with `job_id`, `request_id` (the current `requestId`), and `answers` in question order, e.g. `["CSV", ["Name", "Amount"]]`. Check `multiSelect` and `allowOther`. To decline, omit `answers` and set `decline: true`. Wait again on the same job. The original timeout and execution slot still apply. Saved sessions and forks inherit the setting, but pending requests expire on restart.
- Only decide within the user's instructions. Never send secrets or substitute an answer for user approval. Tool permission requests cannot be approved through this channel. Use `send_agent_message` for a question in a completed text response.
- Attach images to a new or continued turn with `images: ["before.png", "after.jpg"]` and a vision-capable model. Paths resolve from `cwd`. Each file must resolve inside an explicit `policy.allowedCwdRoots` entry, have a PNG or JPEG signature and fit `policy.maxFileBytes` (default 200,000 bytes). Limit: four files and 4 MiB total. A failed check rejects the request. Review images before sending them to a model. CLI history may contain images and answers when `persist` is enabled.

### Saved conversations, steering, commands, and cache

- **Saving is opt-in.** `persist: true` on `start_agent`/`run_agent` keeps the conversation in the CLI's own history (full-access Codex and Claude only). Send the next message to the same `conversation_id` to resume it; a failed turn is never re-run automatically. After a restart, find it under `savedConversations` in `list_agents` by its `label`. The local ledger stores IDs, model, working directory, and label, never prompts or responses. Set `policy.persistConversations: true` to make saving the default.
- Recovery depends on what the CLI has written to disk. If Claude Code stops before saving the first input, the ledger may list an ID that cannot be resumed. Check the working directory for changes before continuing in a new conversation.
- **Forks** start from the point where `fork_conversation` was called, even if the source moves on. `fork_session_id` branches from a session you used directly in the CLI, leaving the original unchanged.
- **Closing** keeps a saved conversation. `delete_saved: true` also deletes the CLI's history for it.
- **Commands** that change the model, effort, settings, permissions, MCP servers, or authentication are rejected because they would bypass the allowlist and fixed controls.
- **Cache**: `list_agents` and `usage_summary` report `cacheHitRate`, or `null` when the CLI does not report it. Forking one prepared conversation reuses its cached prefix better than starting separate ones.
- agy supports none of these operations here; they are rejected rather than emulated.

## Configuration and updates

Optional: copy `config.example.json` to `config.json`. Relative `dataDir` and `allowedCwdRoots` paths resolve from the installation directory. An empty `allowedCwdRoots` means unrestricted working directories, but disables host-side `files` attachments.

### Antigravity CLI (agy)

`agy` is called only through its official headless print mode (`--input-format stream-json --output-format stream-json`), with the prompt sent as one JSON line on stdin. The ACP server, the local language server, and stored credentials are not used. Verified with agy 1.5.31.

- **Models**: taken from `agy models` (for example `gemini-4-neon-high`). The model ID already encodes the reasoning effort, so omit `effort`; specifying one is rejected.
- **full-access**: starts with `--dangerously-skip-permissions` and a session-only `--settings` rule that denies `mcp(*)`, so the child cannot re-delegate to this MCP or drive desktop-control MCP servers. Conversations continue natively in the same process; switching models mid-conversation is not supported.
- **read-only**: approvals are not skipped, and `write_file(*)`, `command(*)`, `mcp(*)`, and `execute_url(*)` are denied. Live tests confirmed that edits, notebook edits, writes by subagents, shell commands, MCP tool calls, and browser actions are denied. File reads and web fetches are not restricted. This is the CLI's permission system, not OS isolation.
- **workspace-write** and **brokered** are not supported. Headless agy runs approve pending operations without asking, and deny rules take precedence over allow rules, so “write only inside the workspace” cannot be expressed.
- **Verification**: before launch, a generation-free `agy -p /permissions` run checks that the deny rules are in effect; the `init` event must report the requested model and permission mode, otherwise no input is sent.
- **Your settings**: `permissions` from `~/.gemini/antigravity-cli/settings.json` are preserved and merged. An unparsable file prevents launch. Other user settings (skills, rules, defaults) still load.
- **History**: agy saves conversations on disk. After the child exits, its conversation is deleted with `agy conversations clean -y <id>` (including subagents), and the remaining `brain/<id>` folders are removed. Failures are returned as warnings. Other internal agy data is not covered.
- **Cancellation**: agy has no turn interrupt in this mode, so cancelling terminates the child and the conversation cannot continue.

### OpenAI-compatible APIs

For OpenAI-compatible APIs, configure `baseUrl` and, if needed, `apiKeyEnv` (an environment variable **name**, never a key value). If `/models` does not report effort choices, configure verified `modelEfforts` or `efforts`, or use `effortParam: null` to explicitly disable effort. Unknown effort support is rejected.

### Updates

After active jobs finish, stop this MCP connection. Check `git status --short` and preserve any edits. In a clean clone, run `git pull --ff-only`, `npm ci --ignore-scripts`, the tests, release checks, and installation verification above, then reconnect. Re-register if the clone or Node executable moved. Preserve `config.json`, `allowlist.json`, and `data/`; never publish them. Run logs contain metadata, not prompts or responses, but remain private operational data.

Source cloning is the only installation path. There are no separate distribution archives or cross-machine deployment scripts. npm registry publication is intentionally disabled by `private: true`.

## Verification and license

```sh
npm test                  # Offline tests, including mock MCP/CLI integration
npm run check:release     # Syntax, lock, Git source boundaries, licenses, local links
npm run test:smoke        # Optional: real CLI model discovery, no generation
npm run test:cli          # Optional: real Codex/Claude CLIs against a local mock API, no login or usage
```

Real-model tests are separate, consume service usage, and are not run in CI (for agy: `node test/full-access-live.mjs agy <model> -` and `node test/agy-live.mjs <model>`). Passing automated tests does not guarantee live-model availability or compatibility with future CLI versions. Platform restrictions are documented in the Japanese README.

Licensed under [Apache-2.0](LICENSE). Codex-derived lifecycle code retains its source attribution and upstream notices in [third_party/codex](third_party/codex/README.md) and [NOTICE](NOTICE). External CLIs and dependencies retain their respective licenses.
