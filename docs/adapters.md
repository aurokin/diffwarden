# Reviewer Adapters

Adapters run reviewer engines and return text or structured output. Core CLI logic owns
target resolution, prompt assembly, parsing, validation, aggregation, and rendering.

Diffwarden supports only the latest released version of each coding-agent CLI/SDK. Adapter
behavior (flags, effort vocabularies, listing surfaces) tracks the current engine release;
older binaries are not compatibility targets, and anything they reject surfaces as the
engine's own error.

For the source-of-truth capability table, see [`features.md`](./features.md). This page
explains adapter behavior and operational notes.

## September 4 SDK refresh

These are repository SDK versions, independent of installed CLIs and review-prompt sources.

| Reviewer | Previous SDK | Updated SDK |
| --- | --- | --- |
| Claude | 0.3.167 | 0.3.261 |
| Cursor | 1.0.18 | 1.0.31 (1.7.0 since Diffwarden 0.6.1) |
| Pi | 0.75.3 | 0.84.4 (1.11 since Diffwarden 0.6.1) |
| Droid | 0.3.0 | 0.9.1 |
| Copilot | 1.0.0 | 1.0.13 (`@microsoft/copilot-sdk` 2.0.16 since Diffwarden 0.8.0) |
| Codex | No SDK dependency | App-server protocol checked against CLI 0.153.4; 0.177.3 and 0.180.0 since 0.6.1 |

Codex's original review source was May 28 commit `462deb0426bf`. The review-process
refresh and source revisions are recorded in [ADR 0003](adr/0003-codex-review-process.md).

On December 24 the Claude SDK moved from 0.3.261 to 0.3.357 and became an exact pin. The SDK
ships almost daily, carries a matching Claude Code executable, and has changed behavior inside
the 0.3 line (error results now throw, settings are delivered differently). A caret range would
let an npm install of Diffwarden pick up a version this adapter was never checked against.

## Adapter Families

SDK adapters remain the default for:

- `cursor`
- `claude`
- `pi`
- `droid`
- `copilot`

CLI-only reviewers use `transport: "cli"` automatically:

- `codex`
- `gemini`
- `opencode`
- `grok`
- `antigravity`

Codex also has an opt-in app-server transport:

```json
{
  "reviewers": [
    {
      "id": "codex-app-server",
      "engine": "codex",
      "transport": "app-server"
    }
  ]
}
```

SDK-backed families can also opt into CLI transport through config.

## Reviewer Discovery

`diffwarden reviewers discover` decides whether each adapter path is usable on the current
host using token-free probes only; it never spawns a review or spends model budget. The
capability registry (`src/adapters/capabilities.ts`) owns both the per-engine probe targets
and the auth signals, so discovery stays aligned with the adapters without duplicating
knowledge.

Probes by transport:

- SDK transports check whether the adapter's SDK npm package resolves (for example
  `@anthropic-ai/claude-agent-sdk`, `@cursor/sdk`, `@github/copilot-sdk`). Resolution is
  side-effect-free and does not load or execute the package. ESM-only packages whose
  `exports` map omits a `require` condition are resolved through `import.meta.resolve` with a
  `require.resolve` fallback.
- CLI and app-server transports check whether the default executable resolves on `PATH`
  (for example `codex`, `cursor-agent`, `gemini`, `agy`).

Auth signals, layered on a present executable or package:

- Environment-variable auth (for example `ANTHROPIC_API_KEY`, `CURSOR_API_KEY`,
  `OPENROUTER_API_KEY`) is `verified` when the variable is set and non-empty.
- Credential-file auth (for example `~/.codex/auth.json`, honoring `$CODEX_HOME`) is
  `verified` when the file is readable.
- Engines that own their own login flow (`loginDelegated`) report `available`/`unverified`
  when present but unverified, because Diffwarden cannot confirm the login without spending.
- Engines whose environment variables are optional report `requires_env` when the variable is
  absent but the engine can still authenticate another way.
- Engines that need credentials and expose neither a delegated login nor optional env vars
  (notably `codex`) report `missing_auth` when no credential file is present.

`--deep` additionally runs `diffwarden doctor`'s adapter preflight for present engines, which
may spawn CLIs or call provider APIs. Preflight outcomes refine the shallow classification: a
pass marks the candidate `available` but preserves the shallow `authState` rather than claiming
verification the preflight did not perform — CLI/app-server preflight delegates auth to the
executable, so a delegated-login engine such as `grok` (no token-free credential signal) stays
`available`/`unverified` after a pass, while a candidate already `verified` token-free stays
`verified`. A
missing-auth error yields `missing_auth` (and a pass never overrides a shallow `missing_auth`),
a reviewer-environment error yields `unsupported_host`, a missing executable yields
`missing_executable`, and any other failure yields `preflight_failed`. Discovery output reports
the environment-variable names and credential-file paths it probed but never their values.

## Tool Policy Guidelines

Reviewer adapters should expose the smallest useful read-only tool surface whenever the
underlying SDK, app-server, or CLI allows it. The reviewed patch remains the source of truth,
but reviewers need enough local context to inspect surrounding code, tests, and helper APIs.

Preferred tools are direct file and repository inspection primitives: read files, list or glob
files, grep/search text, and equivalent read-only repository queries. Avoid write-capable tools,
patch/edit tools, shell execution, external publishing, browser/web fetch, task spawning,
subagents, memory/session mutation, and broad plugin surfaces unless a provider transport cannot
perform a useful review without them. If shell access is the only practical inspection path,
constrain it to read-only commands and document the weaker enforcement level.

Prefer explicit allowlists over denylists whenever the transport supports them. Denylists are
fallbacks for transports that do not provide a stable allowlist surface or where the allowlist is
too coarse to run a useful review. When a provider adds unavoidable native control tools around a
read-only/spec mode, document that exception separately instead of broadening the allowlist by
category.

Do not impose adapter-specific tool-call, turn, step, or default wall-clock caps for normal
reviews. A reviewer timeout is only a run-level circuit breaker when the user or config
explicitly sets one. Tool budgets can stop a real review before the model has enough evidence,
especially on providers that use several small read/search turns.
If a provider has an unavoidable native cap, surface that as a transport limitation rather than
treating it as Diffwarden policy.

Every adapter should document its effective read-only capability as one of:

- `enforced`: the transport provides a native read-only mode, sandbox, or spec mode.
- `tool-restricted`: Diffwarden exposes only read-oriented tools, but enforcement depends on
  the provider runtime.
- `prompt-only`: Diffwarden asks for read-only behavior, but hard enforcement is not proven.

## Model And Effort Metadata

Adapters keep the legacy `model` and `effort` metadata fields and also report explicit
resolution fields when the runtime exposes enough information:

- `requestedModel` / `requestedEffort`: the value from config or CLI flags.
- `resolvedModel` / `resolvedEffort`: the effective value Diffwarden can prove was selected.
- `modelResolutionSource` / `effortResolutionSource`: where that resolution came from.

Resolution sources rank by provenance. Provider-observed sources such as `provider-init` and
`provider-result` are runtime evidence. `provider-local` means provider-owned local settings or
session files supplied the value; it can fill gaps but should not override explicit selected
values by itself. `config` means the value came from Diffwarden reviewer configuration; it is
clearer than treating configured values as direct CLI requests, but it is still lower confidence
than runtime evidence. `env` means the value came from `DIFFWARDEN_MODEL` or
`DIFFWARDEN_EFFORT`. `requested` means the value came from a per-run CLI override.
`adapter-default` and `adapter-selection` mean Diffwarden selected or translated the value
locally. `diffwarden-default` means Diffwarden filled an unset effort from the capability
matrix's per-transport `defaultEffort`; it ranks above `adapter-default` but below
`adapter-selection`, so adapter clamping still wins over the injected default.

When the Claude SDK model preflight proves a `diffwarden-default` effort is unsupported by
the selected model, the adapter drops effort entirely rather than failing and records
`effortDropped: "model-unsupported"` without `effort`/`resolvedEffort` fields. Efforts the
user requested through flags, env, or config never degrade this way; they fail preflight.
The Claude CLI transport has no catalog access, so a `diffwarden-default` effort is passed
through as `--effort high` and unsupported-level resolution stays with the platform, the
same as explicit effort passthrough.

Current SDK coverage:

| Adapter | Model resolution | Effort resolution |
| --- | --- | --- |
| Cursor SDK | Preflight resolves aliases through `Cursor.models.list`; run output prefers the SDK result model. | Sends effort through the model's own effort parameter from `Cursor.models.list` and rejects levels that parameter does not list. Models without one report the request as unsupported. |
| Claude SDK | Reports the model that answered (`provider-result`), or the model Diffwarden passes to the SDK before the run, using `sonnet` when no override is configured. | Maps public effort values to Claude native effort. `off` disables thinking where the model allows it and otherwise runs as `low`. |
| Pi SDK | Reports the selected authenticated provider/model from Pi's model registry. | Reports the requested and clamped Pi thinking level. |
| Droid SDK | Reads the effective spec-mode model from `session.settings`. | Reads the effective spec-mode reasoning effort from `session.settings`. |
| Copilot SDK | Reports the requested model and promotes provider-result model metadata from `assistant.usage` / `assistant.message` events when available. | Maps `minimal` to `low`, sends `max` when the model advertises it and `xhigh` otherwise, omits SDK reasoning effort for `off`, and promotes provider-result effort metadata when available. |

CLI transports always report deterministic values that Diffwarden passes on the command line:
`requestedModel` / `requestedEffort` preserve configured or per-run overrides, and
`resolvedModel` / `resolvedEffort` reflect CLI-native values when Diffwarden can prove them.
Configured overrides use the `config` source. Environment defaults use `env`. Per-run overrides
use `requested`. When a CLI emits stable machine-readable runtime JSON or JSONL metadata,
provider-observed `resolved*` fields take precedence over deterministic argv metadata. CLI
defaults remain omitted when the executable does not expose a structured runtime value.

The Codex app-server transport follows the same metadata convention. It additionally records
`transport: "app-server"`, `ephemeral: true`, `execEnabled: true`, `appServerMode`,
`codexHome`, `codexHomeShared`, `webSearchPolicy`, `codexReviewMode`, and app-server lifecycle
metadata because command execution is intentionally still available for this transport.

## Model Catalogs

Interactive setup's model picker is backed by per-adapter `listModels(input)` implementations
returning `ModelCatalogEntry` rows (value, optional display name/description, optional
per-model `supportedEffortLevels`, optional `default` mark). A transport declares
`supportsModelCatalog` only when a listing surface exists for it; the setup flow fetches once
per engine + effective transport (+ provider) per session behind a 10-second timeout, and any
failure degrades to free text with a one-line notice. Two review paths also read a catalog, to
map the requested effort onto the model: Cursor SDK runs with an effort, and Copilot at `max`.

Per-engine listing surfaces:

| Engine | Surface | Transports listing |
| --- | --- | --- |
| claude | SDK `query.supportedModels()` under the model-preflight lockdown | sdk only (the CLI has no listing surface) |
| cursor | `Cursor.models.list` with `CURSOR_API_KEY` on sdk; `cursor-agent models` under delegated login on cli | sdk + cli |
| codex | Forced stdio-isolated app-server `initialize(experimentalApi)` → paginated `model/list` | cli + app-server (same binary and auth.json) |
| pi | SDK `ModelRuntime.getAvailable()` with shared local auth (probed, never created) | sdk + cli |
| opencode | `opencode models` plain `provider/model` lines — ids only, no effort metadata | cli |
| copilot | Staged isolated SDK runtime (same staging as reviews, scoped to the setup cwd) → `client.listModels()` | sdk + cli (same backend catalog) |
| droid | SDK `DroidClient.listModels()` over an owned client and process transport; requires `FACTORY_API_KEY` | sdk + cli |

Diffwarden does not list models for gemini, grok, or antigravity, so their model field stays
free-text. Their CLIs can print a catalog (`gemini models`, `grok models`, `agy models`), but no
adapter reads it yet.

Catalog invariants:

- Entries are suggestions, never validation: free-typed model ids stay first-class through
  the picker's creatable row, and preflight remains the auth/model gate.
- `supportedEffortLevels` contains exactly the efforts diffwarden can deliver to that model
  over the effective transport — the delivery mappers are authoritative. Native disable
  values (`none`/`off`) are surfaced as diffwarden `off` only where the transport can
  actually deliver disabling for that model; `minimal` appears whenever `low` is deliverable
  (delivery maps minimal → low); native `max` survives only where it is passed verbatim
  (codex, copilot, droid, pi) and is dropped where delivery collapses max → xhigh. Models with no
  effort signal stay un-narrowed rather than collapsing the effort menu.
- Provider-scoped reviewers (pi, opencode) list bare model ids; the provider rides in the
  reviewer's `provider` field, so values never double-qualify.
- Auth failures classify to a single actionable line per engine —
  `<engine> is not authenticated — run <command>` — never raw SDK/CLI error output.
- Aborted fetches (timeout, Esc) actively tear down: codex's isolated close kills the child
  group and removes the temp CODEX_HOME, copilot's abort listener stops the client and
  removes the staged base directory, droid passes the signal into `createSession`, and the
  CLI-backed listers kill their child process. No reviewer subprocess or temp directory
  outlives a catalog fetch.

Opt-in live catalog tests assert each engine's fetch returns a non-empty catalog on an
authenticated machine. Catalog listing itself spends no model budget, but the command keeps
the live-suite spend opt-in so consent always comes from the caller's environment:

```bash
DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:catalog
DIFFWARDEN_ALLOW_MODEL_SPEND=1 INTEGRATION_DISABLE=cursor,pi pnpm test:live:catalog
```

## Codex CLI

The Codex CLI path runs `codex exec` instead of `codex review` so Diffwarden can use its
shared schema-constrained prompt and parse the final message through the normal
`ReviewResult` schema. The CLI invocation uses `--json`, `--sandbox read-only`, `--ephemeral`,
`--output-schema`, `--output-last-message`, and `--cd <repo>`. Diffwarden sets
`web_search = "disabled"` by default. Web search and effort go through `--web-search` and
`--effort` when the installed CLI lists them in `codex exec --help` (0.180 and later), and
through the older `-c web_search=` and `-c model_reasoning_effort=` otherwise.

`provider` on a Codex reviewer selects a Codex `model_provider`, either built in or defined
under `[model_providers]` in your Codex config. `model` is passed unchanged.

### Isolated Codex home

When your Codex config marks a repository trusted, Codex launches the MCP servers in that
repository's `.codex/config.toml` outside the sandbox and loads its hooks. The CLI
transport and the default app-server mode therefore run Codex with a temporary `CODEX_HOME`
that has no trust entries. The repository's `AGENTS.md` still reaches the reviewer; its
`.codex` config, MCP servers, hooks, and rules do not.

The temporary home links `auth.json` and `.env` from your Codex home, so refreshed tokens are
saved to your real login (under its own `auth.lock`), and carries over only these `config.toml` settings:

- Model selection: `model`, `review_model`, `model_provider`, `model_reasoning_effort`,
  `model_catalog_json`, and `service_tier`.
- Provider and login: `[model_providers]`, `openai_base_url`, `chatgpt_base_url`,
  `forced_login_method`, and `forced_chatgpt_workspace_id`.
- `AGENTS.md` discovery: `project_doc_max_bytes`, `project_doc_fallback_filenames`, and
  `project_root_markers`.
- Restrictions and platform: `[shell_environment_policy]`, `[analytics]`, and `[windows]`.

MCP servers, plugins, hooks, rules, skills, and other settings from your Codex home do not
apply to these reviews. The CLI transport also links the `AGENTS.md` in your Codex home; the isolated
app-server does not.

Reviews in every Codex mode turn off subagents, goals, sleep, user questions, hooks, and skill
MCP installs. They also turn off Codex's shell snapshot, which would run your shell startup files
in the repository, outside the sandbox. Isolated reviews also turn off plugins, apps, computer
use, browser use, and image generation.

A Codex login stored in the OS keyring (`cli_auth_credentials_store = "keyring"`) is tied to
the path of your Codex home. For those logins the CLI transport keeps your real `CODEX_HOME`
and passes `--ignore-user-config` and `--ignore-rules` instead, which removes trust entries
the same way. A custom provider with `requires_openai_auth = true` cannot be combined with a
keyring login. The app-server transport always needs `auth.json`.

The CLI path is `enforced` by Codex's read-only sandbox and headless approval policy. It is
not small-tool allowlisted: Codex may still use its normal shell/repository inspection path,
but writes and approval escalations are constrained by Codex's sandbox and approval policy.

## Codex App Server

```bash
diffwarden review --target uncommitted --reviewer codex-app-server
```

The Codex app-server path is configured through a named reviewer with
`transport: "app-server"`. By default each review starts its own `codex app-server` over stdio
with an [isolated Codex home](#isolated-codex-home). The review starts an ephemeral read-only
thread, sets Codex `web_search` to `"disabled"` by default, and requests JSON-schema turn
output. Before 0.6.1 the default was `auto`, which shares your Codex home.

The structured path adapts Codex 0.153.4's detached review-agent inspection process
and repository-rule attribution. The stable review contract is delivered through
`developerInstructions`; target, focus, provenance, and patch remain user input.
Codex's model-specific base instructions are preserved. This is a fresh structured
turn, not native `review/start`, whose API does not accept an output schema. Upstream has
since removed detached delivery. See the
[integration decision](adr/0003-codex-review-process.md).

Async questions and commentary do not replace a completed review answer. An aborted
review requests interruption of its own thread before disconnecting from a shared
server. Turn failures retain available monitoring explanations without automatic resume.

Diffwarden's structured app-server mode sends `approvalPolicy: "never"`, `sandbox:
"read-only"`, `ephemeral: true`, no client dynamic tools, and a turn-scoped read-only sandbox
policy with network access disabled.

The Codex home resolves from `appServerOptions.codexHome`, then `DIFFWARDEN_CODEX_HOME`, then
`DIFFWARDEN_CODEX_AUTH_HOME`, then `$CODEX_HOME`, then `$HOME/.codex`. In `stdio-isolated` mode
`DIFFWARDEN_CODEX_AUTH_HOME` comes first, and the resolved home is only the source of auth and
the settings listed above.

`appServerOptions.mode` controls lifecycle:

- `stdio-isolated`: use a temporary `CODEX_HOME` and stdio app-server process for each review.
  This is the default.
- `auto`: attach to an existing socket and launch only if none exists.
- `attach`: attach only and fail if the socket is unavailable.
- `launch`: reuse an existing socket or launch the shared server.

`auto`, `attach`, and `launch` share your Codex home, including its config, plugins, apps, and
daemon state. If that home trusts the reviewed repository, the repository's
`.codex/config.toml` also applies to the review. Diffwarden reads the server's config layers
and disables each MCP server the repository adds, turns hooks off, and stops the review if the
server does not report its layers. Other repository settings, such as extra instructions or
shell environment variables, still apply. Use these modes only for repositories you trust, or
set `appServerOptions.codexHome` to a dedicated home such as `~/.codex-diffwarden` that trusts
none.

`appServerOptions.webSearch` controls Codex's thread-level web-search override:

- `disabled`: set `web_search = "disabled"`. This is the default.
- `enabled`: set `web_search = "live"`.
- `inherit`: do not set `web_search` on the thread.

In `stdio-isolated` mode, `inherit` copies the source Codex home's top-level `web_search`
setting into the temporary `CODEX_HOME` when one is configured.

`appServerOptions.reviewMode` controls the review protocol:

- `structured`: use Diffwarden's schema-constrained `turn/start` flow. This is the default.
- `native`: use experimental Codex `review/start` mode and return Codex's rendered review
  text. This mode does not preserve structured findings in Diffwarden artifacts unless the
  text contains parseable `ReviewResult` JSON.

Codex native review mode disables web search inside the review task, even when the parent
thread has `web_search = "live"`. Diffwarden reports native-mode `webSearchMode` and
`effectiveWebSearchMode` as `"disabled"`; the requested parent-thread mode is preserved as
`requestedWebSearchMode` when applicable. Native mode carries configured effort overrides
through thread config as `model_reasoning_effort` because `review/start` does not accept a
per-request effort field.

Command execution is currently left enabled for this transport so Codex can use
its normal repository inspection path. Diffwarden sets approval policy to `never`, uses a
read-only sandbox policy, denies approval escalation requests, and rejects dynamic tool calls.
Diffwarden does not call app-server `command/exec`; that is a separate client API. The
remaining shell/unified-exec exposure is Codex-native model tool behavior, and Diffwarden
exposes this fact as `execEnabled: true` in preflight and adapter metadata. A later hardening
pass can explore disabling shell/unified exec once the minimum required file-read surface is
proven.

Diffwarden does not add Codex-specific tool-call, turn, step, retry, or equivalent caps. A
configured reviewer timeout, when set, remains the run-level limiter. Codex-native limits that
can still affect a review include model context/truncation behavior, command output capture and command timeout
defaults, app-server socket launch/handshake waits, and native review mode's rendered-text
parsing path.

## Cursor SDK

```bash
diffwarden review --target uncommitted --reviewer cursor
```

Requires `CURSOR_API_KEY` in the environment. For local development with zsh-based
dotfiles, an interactive shell may be needed if the key is exported from `.zshrc`.

```bash
zsh -lic 'pnpm dev -- review --target uncommitted --reviewer cursor'
```

The adapter uses `@cursor/sdk` local mode with `mode: "plan"`, `sandboxOptions: { enabled: true }`,
`autoReview: true`, empty `settingSources`, no MCP servers, and an ephemeral JSONL local store.
The JSONL store keeps Diffwarden reviews out of Cursor's default persistent local SDK store.
With no setting sources, the repository's `.cursor` and `.claude` hooks, MCP servers, and rules
are not loaded. The SDK exposes tool allowlisting. Diffwarden allows only `read`, `grep`,
`glob`, and `ls`, excluding shell, writes, MCP, and delegation, and reports
`tool-restricted` read-only capability. Terminal SDK errors retain their message and code.

Effort is a per-model catalog parameter. Diffwarden starts from the model's default variant,
replaces only effort, and fails before starting an agent when the model does not list the level.

The CLI transport must pass `--trust` to run headless, and a trusted workspace runs the
repository's own hooks (`.cursor/hooks.json`, `.claude/settings.json`) and its local
`typescript-language-server`. Diffwarden therefore starts `cursor-agent` in an empty temporary
workspace, adds the repository with `--add-dir`, and points `CURSOR_DATA_DIR` at a temporary
directory so that trust is not remembered. The temporary directory must be outside the
repository. The CLI has no separate effort option: set `model` to an id from
`cursor-agent models`, or to a complete variant such as
`claude-opus-4-8[context=1m,effort=high,fast=false]`. A partial variant is rejected by the CLI.

If Cursor reports that local SDK sandboxing is unsupported on the host, Diffwarden classifies the
reviewer as an environment failure and does not retry unsandboxed. Fix or remove the local Cursor
sandbox config, run on a supported host, or temporarily disable the configured Cursor reviewer with
`enabled: false`.

Several SDK and toolchain dependencies install native or platform-specific artifacts, so
`pnpm-workspace.yaml` explicitly approves their install scripts with `allowBuilds` and
keeps the dependency list mirrored in `onlyBuiltDependencies`.

Live smoke test:

```bash
zsh -lic 'DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:sdk'
```

## Claude SDK

```bash
diffwarden review --target uncommitted --reviewer claude
```

The Claude adapter can use either a locally authenticated Claude Code executable or
`ANTHROPIC_API_KEY`.

```bash
ANTHROPIC_API_KEY=... pnpm dev -- --target uncommitted --reviewer claude
pnpm dev -- --target uncommitted --reviewer claude
```

The adapter uses `@anthropic-ai/claude-agent-sdk` with built-in tools restricted to `Read`,
`Grep`, and `Glob`, isolated setting sources, an empty MCP server map, strict MCP config, no
session persistence, and native JSON Schema output. Current Claude docs distinguish `tools` from `allowedTools`:
`tools` constrains the built-in tool surface, while `allowedTools` only pre-approves tools.
Diffwarden sets both to `Read`, `Grep`, and `Glob`, uses `permissionMode: "dontAsk"` so
unapproved tools are denied, and also sends deny rules for write, shell, web, skill, agent,
workflow, and every other known built-in tool. `LS` is intentionally omitted because the current
Claude tools reference does not list it; `Glob` is the listing primitive for this restricted
review surface.

Both Claude transports also apply these protections:

- **Tool check.** The first message of a run lists the tools the session really has. If it names
  anything beyond `Read`, `Grep`, `Glob`, and the harmless `StructuredOutput` and
  `EndConversation`, the run is stopped and the reviewer fails. Unknown tools count as unsafe.
- **Reads stay in the repository.** `permissions.blockReadsOutsideWorkingDirectories` limits the
  file tools to the working directory plus the repository root, so a review started in a
  subdirectory still sees the whole repository. A symlink that leads out of it is refused.
- **`@path` stays text.** Claude Code normally replaces `@path` in a prompt with the file's
  contents, before any tool permission applies. A diff can contain such text, so prompts are sent
  verbatim: `verbatimPrompts` on the SDK, and a `client_composed` stream-json message on the CLI.
- **No auto memory.** `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` keeps the user's project memory out.

In the default `auto` auth mode, Diffwarden
checks `claude auth status --json` with Anthropic API credentials removed from the child
environment. If that reports a logged-in Claude Code account, the SDK is pointed at the
local `claude` executable and API credentials are removed from the SDK process environment
so Claude Code auth is reused deliberately. If Claude Code auth is unavailable, Diffwarden
falls back to `ANTHROPIC_API_KEY`.

Force a specific Claude SDK auth path with reviewer `sdkOptions.authMode`:

```json
{
  "reviewers": [
    {
      "id": "claude-subscription",
      "engine": "claude",
      "sdkOptions": {
        "authMode": "claude-code"
      }
    },
    {
      "id": "claude-api-key",
      "engine": "claude",
      "sdkOptions": {
        "authMode": "api-key"
      }
    }
  ]
}
```

Valid values are `auto`, `claude-code`, and `api-key`.

When local Claude Code auth is selected, Diffwarden first checks that the selected `claude`
executable is version 2.1.257 or newer and supports the review policy flags used by the SDK/CLI
paths. Older versions silently ignore the read limit. In `auto` mode, an
outdated local executable falls back to `ANTHROPIC_API_KEY` when one is available; forced
`claude-code` mode fails preflight with a missing-requirement error instead of running with a
weaker policy.

Long-lived setup tokens (`claude setup-token`, exposed as `CLAUDE_CODE_OAUTH_TOKEN`) are
covered by the `claude-code` auth mode; no separate mode exists. With a `claude` executable
present, `claude auth status` reports the token as logged in and the normal claude-code path
applies. On hosts without a `claude` executable — a headless box with only the token — the
SDK transport still proceeds in claude-code mode using the SDK's bundled Claude Code CLI,
reporting `authMethod: "oauth_token"`; the CLI transport requires the executable and fails
with the standard auth guidance. Two caveats: `claude auth status` reports `loggedIn: true`
for any token value without validating it, so token auth is only proven on the first request
(preflight says so in the auth check detail), and the credential strip that removes
`ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` from claude-code runs deliberately preserves
`CLAUDE_CODE_OAUTH_TOKEN`.

Diffwarden sets no Claude run limits by default; only a configured reviewer timeout caps the
run. Reviewer config can opt into `maxTurns` and `maxBudgetUsd` on both transports. Reaching
either one surfaces as a failure that names the limit instead of a partial review. The CLI's
`--max-turns` flag works but is missing from `claude --help`, so it is passed without a probe; a
Claude CLI that did not know it would exit before making a model request. A Claude CLI
executable without `--max-budget-usd` fails the run rather than silently dropping a spend cap.
Claude-native limits can still stop or shape a run, including model context limits, structured-output
retry behavior, provider output limits, and built-in tool result limits such as Glob result
caps.

Claude reviewers also support `fallbackModel` (config, `--fallback-model`, or
`DIFFWARDEN_FALLBACK_MODEL`) for primary-model overload. When unset and the primary is not
Sonnet-family, diffwarden defaults the fallback to Sonnet; Sonnet primaries and unrecognized
model ids get no default, and the default never selects Haiku. SDK preflight validates the
fallback against the model catalog and run metadata records `fallbackModel`,
`fallbackModelSource` (`requested` or `diffwarden-default`), and — when the result's
`modelUsage` can prove it — `fallbackModelUsed`. The CLI transport probes `--fallback-model`
against `--help`: an explicit fallback on an older executable is dropped with
`fallbackModelDropped: "cli-unsupported"` metadata, while a diffwarden-default fallback is
silently skipped.

Claude Code can also change models during a run. `resolvedModel` always names the model that gave
the last answer. When it differs from the first one, metadata records `modelSwitchedFrom`,
`modelSwitchedTo`, and `modelSwitchReason`: `safety-refusal` when a safety classifier declined the
request (with `modelSwitchCategory` when known), or `fallback` otherwise.

SDK preflight accepts a model by its catalog name or by the full id that name resolves to. A
`claude-*` id the catalog does not list is passed through with a preflight warning, because the
catalog omits ids the API still serves. Any other unknown name fails preflight.

Newer models (Opus and Sonnet 5.5 and later, Haiku 5.5, and Fable) always think: Claude Code
accepts a request to disable thinking and ignores it. For those models effort `off` runs as `low`,
with `resolvedEffort: "low"` and `thinkingOff: "model-unsupported"` in metadata, and setup menus
do not offer `off`. The SDK transport reads this from the model catalog; the CLI transport judges
by model id and treats aliases such as `opus` as models that always think.

Both Claude transports declare the `supportsSystemPrompt` capability: the stable diffwarden
review contract (rubric, read-only tools section, output-shape instructions) is delivered as
the engine system prompt, replacing Claude Code's default, while the per-run engagement
(target, provenance, focus, patch) stays in the user message. The SDK transport passes the
contract as `systemPrompt` in query options (never during model preflight); runs record
`systemPromptMode: "system-prompt"` metadata. The CLI transport probes `--system-prompt`
against the same `--help` output the review policy check already fetches — the flag is
optional, not policy: an executable without it falls back to the concatenated single prompt
via stdin and records `systemPromptMode: "concatenated"`. The CLI also probes `--bare` and
appends it only for api-key auth runs (Claude Code's `--bare` restricts auth to API keys and
skips hooks, plugins, and other session startup), recording `bare: "true"/"false"`.

Schema-invalid structured output is no longer retried inside the adapter: the run passes the
payload through unvalidated and diffwarden's core repair pipeline takes over (one short
`runStructured` repair request against the same reviewer, then a single labeled re-run — see
SPEC §10). The Claude adapter implements `runStructured` as a one-shot, tool-free,
schema-constrained query; `error_max_structured_output_retries` returns labeled empty output
(the SDK surfaces no repair material for that subtype) so core goes straight to the labeled
retry.

The Claude SDK transport declares `supportsModelCatalog`: `claudeAdapter.listModels` fetches the
live model catalog via the same locked-down `query.supportedModels()` pattern model preflight
uses, mapped to `ModelCatalogEntry` (value, display name, description, supported effort levels,
and a `default` mark on diffwarden's default model). Interactive setup uses it for the model
picker; see [Model Catalogs](#model-catalogs) for the cross-engine listing surfaces and
invariants.

Live smoke test:

```bash
DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:sdk
```

## Pi SDK

```bash
diffwarden review --target uncommitted --reviewer pi --model anthropic/claude-sonnet-5-6
```

The adapter loads `@earendil-works/pi-coding-agent`, checks environment-backed
authenticated models, runs with a scoped model list, and captures structured output through
a terminating `review_output` tool.

When no model is configured, Pi selects the first authenticated model from the scoped model
list. Diffwarden keeps that behavior for ad hoc `--reviewer pi` runs, but preflight reports
`piImplicitModelSelection` metadata and warns when more than one candidate model exists.
Reusable provider-heavy profiles should pin `provider`, `model`, and usually `effort` in
config so results do not drift with environment variables, login state, or Pi model registry
ordering.

The adapter creates Pi's asynchronous `ModelRuntime` with in-memory credentials and
`modelsPath: null` by default. It only sees provider credentials from environment variables.
Set `sdkOptions.authSource: "shared"` on the reviewer to load the Pi CLI's on-disk
`auth.json`, including OAuth logins like
`openai-codex`, and refresh OAuth tokens with file locking. This shares the CLI's
credentials without spawning the `pi` executable, so it avoids macOS executable-trust
prompts. `sdkOptions.authPath` overrides the default `auth.json` location (a leading `~` is
expanded); it requires `authSource: "shared"`. Preflight and output metadata report the
active `authSource` (and `authPath` when set). The default stays isolated to keep tests
credential-free. Note that shared mode writes to `auth.json` on disk: it creates the file
and its parent directory if absent, and rewrites the file when refreshing an expired OAuth
token, so it is the one path where a review run mutates state outside the repository.

Diffwarden uses Pi SDK 1.11 and accepts only its patch releases, because Pi makes breaking
changes in minor releases. After each use it waits for Pi to finish saving credentials, so an
OAuth token refreshed during a review is not lost. SDK reviews report the session's `tokens` and
`cost` as `usage`. The cost is in US dollars and can be Pi's estimate from its model catalog.

Pi 1.0.3 renamed the `azure-openai-responses` provider to `azure`. Reviewers configured with the old
name keep working on both transports. Pi does not rename the entry in its own `auth.json`: rename
the key there, or run `/login` again. The `AZURE_OPENAI_*` variables did not change.

The Pi path reports a tool-restricted read-only capability. It passes only `read`, `grep`,
`find`, `ls`, and `review_output` as active tools, uses an extension-free resource loader,
and keeps tests credential-free by default.

Pi tool names stay Pi-native, but Diffwarden maps them to the shared review policy this way:

| Pi tool | Policy role |
| --- | --- |
| `read` | read file contents |
| `grep` | search file contents |
| `find` | find files by name or path |
| `ls` | list directories |
| `review_output` | SDK-only structured termination tool |

The SDK path enables exactly `read`, `grep`, `find`, `ls`, and `review_output`, with
`review_output` as the only successful structured-review termination path. The CLI path enables
only `read,grep,find,ls`; it cannot use the SDK custom termination tool and instead returns
JSONL/text from `pi --print --mode json`.

Both Pi transports disable ambient context surfaces where the transport exposes a switch. SDK
runs use an extension-free resource loader that returns no extensions, skills, prompts, themes,
agents files, system prompt, or appended system prompts. CLI runs use `--no-session`,
`--no-extensions`, `--no-skills`, `--no-prompt-templates`, `--no-themes`, and
`--no-context-files`.

Those switches do not cover `.pi/settings.json`, which can name a command that Pi executes, or
`.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md`, which change the system prompt. Pi loads them from a
folder you have trusted. CLI runs therefore also pass `--no-approve`, which ignores saved trust for
that run. Pi versions before 0.79.0 have no such flag and always load these files, so Diffwarden
refuses to review a repository that contains one of them with those versions. SDK runs never read
them.

Diffwarden passes `SettingsManager.inMemory()` to Pi SDK review sessions. This prevents
global or project Pi `settings.json` files from changing review runtime behavior. Review
sessions use explicit Pi defaults for `transport: "auto"`, `steeringMode: "one-at-a-time"`,
and `followUpMode: "one-at-a-time"`. Set `sdkOptions.settings` on the reviewer to override
supported Pi SDK runtime fields such as `transport` or `thinkingBudgets` without inheriting
settings files; unsupported keys are rejected rather than ignored. Preflight and output
metadata report those runtime fields plus the Pi-native settings that can affect runtime
duration: agent retry enabled/max retries/base delay, provider
request timeout/retry/max retry delay, compaction enabled/reserve/keep-recent tokens, and
HTTP idle timeout, 300000 ms by default. These are
Pi-native/provider-native controls, not Diffwarden tool-call or step caps. A configured reviewer
timeout, when set, is the Diffwarden-owned run-level circuit breaker.

Diffwarden does not add Pi-specific tool-call, turn, step, retry, or equivalent caps. The
provider-owned limits that can affect a run are Pi SDK settings and provider transport behavior:
agent retry, provider request timeout/retry/max retry delay, compaction, transport selection,
message delivery mode, thinking budgets, and HTTP idle timeout when exposed by the installed SDK.

Live smoke test:

```bash
DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:sdk
```

By default, the smoke test requests `anthropic/claude-sonnet-5-6`. Select another
authenticated model with `PI_SMOKE_MODEL`.

```bash
PI_SMOKE_MODEL=anthropic/claude-opus-4-5 DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:sdk
```

### Pi SDK versus CLI comparison

Run the credential-free comparison fixture when changing Pi SDK or Pi CLI review behavior:

```bash
pnpm vitest run --config vitest.unit.config.ts test/pi-comparison.test.ts
```

The fixture keeps the expected transport differences explicit. The SDK path uses `read`,
`grep`, `find`, `ls`, and terminating `review_output` tool-call capture; output metadata
reports `captureMode: "tool-call"`. The CLI path runs `pi --print --mode json`, disables
sessions, extensions, skills, prompt templates, themes, context files, and project files under
`.pi`, restricts tools to `read,grep,find,ls`, and parses JSONL/text output; output metadata reports
`captureMode: "text"`.

Optional live comparison runs are separate from the default loop and must keep the spend guard.
Pin a cheap or specific authenticated model rather than relying on Pi model registry order.

```bash
PI_SMOKE_MODEL=anthropic/claude-sonnet-5-6 DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:sdk
DIFFWARDEN_LIVE_CLI=pi DIFFWARDEN_LIVE_PI_MODEL=anthropic/claude-sonnet-5-6 DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:cli
```

For provider-qualified CLI runs, either pass the full provider/model string in
`DIFFWARDEN_LIVE_PI_MODEL` or split it across `DIFFWARDEN_LIVE_PI_PROVIDER` and
`DIFFWARDEN_LIVE_PI_MODEL`. `DIFFWARDEN_LIVE_PI_EFFORT` maps to the CLI `--thinking` flag.

## Droid

```bash
diffwarden review --target uncommitted --reviewer droid-cli
```

Prefer Droid's CLI transport for routine reviews. It follows the current `droid exec`
surface, uses `--use-spec`, leaves `--auto` unset so Droid Exec stays in its documented
default read-only autonomy mode, and passes an explicit tool allowlist:
`read-cli`, `glob-search-cli`, `grep_tool_cli`, `ls-cli`, and Droid's spec-control
`exit-spec-mode` tool. The allowlist flag is `--only-tools`, or `--enabled-tools` on Droid
versions before 0.212.0. Versions that accept `--tool-execution-mode` also get `direct-only`, so
no script tool can call other tools. Diffwarden preflights the installed CLI for those flags
and runs `droid exec --list-tools --output-format json` with the same allowlist before running a
review, so Droid CLI tool ID changes fail closed. The same call validates the model, so aliases
such as `claude-opus-*` work when the installed Droid accepts them. Droid CLI invocations also
receive a Diffwarden-scoped `--log-group-id` for Factory log filtering.

### Repository configuration

Droid starts the hooks, MCP servers, and plugins in a repository's `.factory` directory, and in
those of its parent directories up to the git root. `droid exec --list-tools` starts the MCP
servers too. Both Droid transports therefore:

- start every Droid process in an empty temporary directory and name the repository separately;
- require Droid's folder trust (`--require-folder-trust`), which makes Droid skip the repository's
  hooks, MCP servers, plugins, skills, custom droids, and `AGENTS.md`;
- refuse the review when Droid would not skip them and the repository has `.factory/hooks.json`,
  `mcp.json`, `settings.json`, `settings.local.json`, `droids`, or `plugins`.

The refusal applies to Droid versions without `--require-folder-trust` (1.28.0 and earlier do not
have it, 1.34.0 does), and to repositories you have trusted: a `trustedFolders` entry for the
repository or a parent in `~/.factory/settings.json`, `FACTORY_COMPUTER_ID`,
`REMOTE_MACHINE_ID`, or `FACTORY_MACHINE_TYPE=ephemeral`. The error names the file and the reason.
Upgrade Droid, remove the trust entry, or use another reviewer. Your own `~/.factory`
configuration still applies.

The Droid CLI JSON result includes a `session_id` but not model or effort fields. When the
local session settings file is available under `~/.factory/sessions`, Diffwarden reads that
Droid-owned settings file to report model and effort when Diffwarden did not already select
those values from config, env, or per-run overrides. The lookup first uses Droid's encoded cwd
directory and then falls back to a one-level session-id search under the default sessions
directory for path-encoding compatibility. If explicit model or non-`off` effort settings were
passed to Droid, Diffwarden keeps those selected values as the primary resolution and records
Droid's session values separately as `droidSessionModel` and `droidSessionEffort`. When both
display names and stable model IDs are present, Diffwarden reports the stable ID. The `off`
effort value is different: Droid CLI omits an off flag, so session settings may still fill the
resolved runtime effort while `requestedEffort` remains `off`. If the settings file is
unavailable, malformed, or stored outside the default sessions directory, Diffwarden keeps the
review successful and omits those runtime fields rather than inferring defaults from CLI help.

The Droid SDK adapter remains available through `--reviewer droid` or configured native
profiles. It uses `@factory/droid-sdk/node` 0.9.1, creates a session, reads resolved model and effort
settings from `session.settings`, streams a prompt with native JSON Schema output, and
runs in Droid's spec interaction mode with autonomy off and the SDK `Read`, `Glob`, `Grep`,
`LS`, and `ExitSpecMode` tools explicitly allowlisted for read-only review behavior. Treat this
path as experimental if Factory UI session history matters, because SDK runs still appear in Droid
session history and may be grouped differently from CLI-created Droid Computer sessions. Set
`FACTORY_API_KEY` for SDK reviews. Local Droid CLI login remains available through CLI
transport. The SDK no longer falls back to local CLI authentication. Diffwarden applies the
tool policy through session settings: it inventories tools, disables every tool outside the
review allowlist, and verifies the effective set with `listTools()` before sending the
prompt. The only extra tool it tolerates is `ToolSearch`, which Droid documents as exempt from
tool controls. It disables built-in skills and rejects permission requests. JSON-RPC sessions ignore
the CLI tool allowlist arguments, so the SDK adapter does not rely on that flag.

Set `sdkOptions.machineId` on a Droid reviewer to target a specific Droid Computer. For live
SDK smoke tests, set `DIFFWARDEN_LIVE_DROID_MACHINE_ID` to the ID from
`droid computer list`.

Droid persists session history under `~/.factory/sessions` and groups sessions by `cwd`.
Diffwarden passes the reviewed repository as `cwd` so Droid can inspect files, and tags its
SDK and CLI sessions with `diffwarden` metadata for discovery. The current Droid CLI and SDK
do not expose an ephemeral/no-history review mode. Diffwarden cannot currently suppress
Droid session history without isolating Factory's home/config directory, which is not the
default review path.

Diffwarden uses Droid CLI `stream-json` only for live debug output, and never raw JSON-RPC. Every
other CLI run stays on single-shot JSON because it is the smallest stable contract for routine reviews and preserves the
existing parse/validation path. Any future reviewer debug capture or streaming should be designed
as an explicit opt-in cross-adapter feature, not as Droid-only review metadata.

Diffwarden does not add Droid-specific tool-call, turn, step, retry, mission, compaction, or
equivalent caps around review runs. A configured reviewer timeout, when set, is the
Diffwarden-owned run-level circuit breaker. Droid-native context limits, structured-output
behavior, session history, and
any provider or organization policy limits still apply.

Live smoke tests:

```bash
DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:sdk
DIFFWARDEN_LIVE_CLI=droid DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:cli
```

## GitHub Copilot

```bash
diffwarden review --target uncommitted --reviewer copilot
```

The Copilot SDK adapter uses `@microsoft/copilot-sdk` 2.x, the successor of the deprecated
`@github/copilot-sdk`, with `mode: "empty"`. SDK 2 loads the runtime into the calling process by
default; Diffwarden starts it as a child process instead, which keeps the review's environment and
working directory isolated. Diffwarden disables
config discovery, custom instructions, MCP Apps, extensions, custom agents,
plugin/skill/instruction directories, session telemetry, coauthor behavior, and schedule
management for review sessions. SDK runs use a temporary Copilot home with filtered auth state
and an empty `mcp-config.json`, because the SDK only serializes explicit `mcpServers` and does
not expose the CLI's `--disable-mcp-server` switch. Infinite sessions are disabled so review
runs do not create persistent workspace checkpoints/history. The session exposes only
Copilot's read/search tools:
`builtin:view`, `builtin:glob`, and content search, which Copilot names `builtin:rg` for GPT
models and `builtin:grep` for others. Copilot silently ignores unknown tool names, so preflight
starts the runtime offline without credentials, reads back the resolved tools, and fails when
viewing, content search, or file search is missing. Each run checks its own session again before
sending the prompt. Diffwarden also scrubs the Copilot environment variables that load
repository hooks, extensions, MCP servers, skills, or instructions before starting the SDK
runtime.
The SDK permission handler
approves `read` permission requests and rejects shell, write, URL, MCP, memory, custom-tool,
hook, extension, and other permission kinds.

Reviews are sent with `responseSchema`, so models that support it must answer in the review
format. The schema leaves out length and range limits, which Anthropic models reject; core still
checks the full schema. The model list does not say which models support schemas. If the provider
refuses the schema before the model answers, Diffwarden repeats the request without it and records
`fallbackReason: "output_schema_rejected"`.

In empty mode the SDK turns off OS keychain access, where `copilot login` normally stores its
token. Diffwarden uses the first login it finds, in this order: `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`,
or `GITHUB_TOKEN`; a token stored in the Copilot configuration file; then `gh auth token`. The
GitHub account needs Copilot access. `diffwarden doctor --reviewer copilot` shows which source
applies, and artifacts record it as `copilotAuthSource`, never the token itself. The CLI transport
does not use the `gh` fallback, for reviews or for its model list.

The SDK path listens for `session.idle` after `session.send()` instead of calling
`sendAndWait()`, whose SDK default wait timeout is not Diffwarden policy. A configured reviewer
timeout, when set, remains the run-level circuit breaker.

By default the SDK path reads Copilot auth from `sdkOptions.baseDirectory`, then
`$COPILOT_HOME`, then `$HOME/.copilot`, stages only auth keys into a run-scoped Copilot home,
and points the runtime at that staged home. Diffwarden rejects SDK reviews when the source
Copilot home resolves inside the reviewed workspace, because Copilot's read/search tools are
intentionally allowed to inspect repository files. Explicit `sdkOptions.executable` runtime
overrides must speak the SDK's protocol (4 for `@microsoft/copilot-sdk` 2.0.x, which Copilot CLI
1.0.129 speaks; others are rejected with instructions). They and GitHub CLI auth directories derived from `GH_CONFIG_DIR`, `XDG_CONFIG_HOME`,
`HOME`, `USERPROFILE`, or Windows AppData must also resolve outside the reviewed workspace.
Set `sdkOptions.executable` to force the SDK runtime to spawn a Copilot-named runtime binary
or readable `.js` runtime entry. Diffwarden launches `.js` entries through Node. Otherwise,
Diffwarden resolves the native executable bundled in the SDK's optional
`@microsoft/copilot-sdk-{platform}` package. The resolved
runtime must live outside the reviewed workspace; source-checkout development installs should
configure an external runtime or use Copilot CLI transport when reviewing the Diffwarden
repository itself.

Copilot CLI transport uses `-p/--prompt` for non-interactive mode, writes the large assembled
review prompt to a run-scoped prompt file, requests JSONL output, and uses the same read/search
tool list. The CLI currently requires `--allow-all-tools` in non-interactive mode. Diffwarden
pairs it with `--available-tools view,grep,rg,glob`, explicit
write/shell/URL denials, disabled built-in and repo-configured MCP servers, disabled custom
instructions, disabled ask-user, disabled remote sessions (`--sync-session=off` or, on older
CLIs, `--no-remote`), `--disallow-temp-dir`, explicit `--add-dir` roots for the
prompt directory and a run-scoped tool-output temp directory, `COPILOT_ALLOW_ALL` scrubbing,
Node loader env scrubbing, and repo-hook override env scrubbing. Each CLI run receives a
temporary `HOME`/`COPILOT_HOME`, isolated `GH_CONFIG_DIR`, and Windows `APPDATA`/`LOCALAPPDATA`
scoped under that same temporary home. Diffwarden copies Copilot auth state from the source
Copilot home and GitHub CLI `hosts.yml` auth from `GH_CONFIG_DIR`, `XDG_CONFIG_HOME/gh`,
`$HOME/.config/gh`, or the standard Windows GitHub CLI config directory; installed plugins,
marketplaces, hooks, MCP config, personal skills, custom agents, other GitHub CLI config, and
user settings are not copied. The resolved Copilot CLI executable must live outside the
reviewed workspace because support probes execute before Copilot's tool policy applies. Copilot
documents that permission approvals do not expose tools filtered out by `--available-tools`,
and that denials take precedence over allow rules.

To call the CLI transport directly, define a reviewer id such as:

```json
{
  "reviewers": [
    {
      "id": "copilot-cli",
      "engine": "copilot",
      "transport": "cli"
    }
  ]
}
```

Then run:

```bash
diffwarden review --target uncommitted --reviewer copilot-cli
```

Live Copilot CLI validation is opt-in and may use subscription-backed requests:

```bash
DIFFWARDEN_LIVE_CLI=copilot DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:cli
DIFFWARDEN_ALLOW_MODEL_SPEND=1 DIFFWARDEN_LIVE_E2E_REVIEWERS=copilot pnpm test:live:e2e
```

## CLI Transports

```bash
diffwarden review --target uncommitted --reviewer codex
diffwarden review --target uncommitted --reviewer gemini
diffwarden review --target uncommitted --reviewer opencode
diffwarden review --target uncommitted --reviewer grok
diffwarden review --target uncommitted --reviewer antigravity
```

The shared CLI adapter performs executable preflight, runs the selected CLI in its most
restrictive documented review mode, and returns either native structured output or text for
the core parser.

Codex CLI sets `web_search = "disabled"` by default to match Codex review mode. Set
`cliOptions.webSearch` to `"enabled"` to opt into live search, or `"inherit"` to leave
Codex's configured default untouched.

Gemini CLI uses `--approval-mode plan` and JSON output, but Plan Mode alone still exposes
web, research, and planning surfaces that are broader than Diffwarden's review policy. For
review runs, Diffwarden writes a temporary Policy Engine admin policy that allows only
`read_file`, `list_directory`, `glob`, and Gemini's grep tool names (`grep_search` plus legacy
alias `search_file_content`), denies every MCP tool at a higher priority than the built-in allow
rule, denies every other built-in tool across all approval modes, passes the same file through
`--policy` and `--admin-policy`, passes an MCP allowlist that names no real server (Gemini crashes
on an empty one), and passes `--extensions none`. The duplicated policy path
preserves Diffwarden's user-tier policy when Gemini ignores supplemental admin policies because a
standard system admin policy directory already exists; a centrally configured admin policy can
still override lower-tier user policies if it explicitly conflicts with Diffwarden's review
policy. Gemini CLI preflight verifies the selected executable supports the required policy flags.
Diffwarden also unsets any inherited `GEMINI_CLI_TRUST_WORKSPACE`, points
`GEMINI_CLI_TRUSTED_FOLDERS_PATH` at a temporary empty trust database, and passes
`--skip-trust`. Gemini currently loads workspace settings before `--skip-trust` sets session
trust, so the isolated trust database prevents a review from inheriting repository workspace
settings or hooks from the user's persistent trusted-folders state while still allowing headless
prompt mode to start. Folder trust can also be switched off in user settings, so the run starts in
an [empty directory](#empty-working-directory) and adds the repository with
`--include-directories`, whose settings Gemini does not load. Gemini CLI policy preflight uses the
same inherited-trust scrub and
temporary trusted-folders isolation for its `--help` capability probe. Gemini may downgrade
approval mode for untrusted startup phases, which is why Diffwarden's generated policy applies
across all approval modes instead of only Plan Mode.
Diffwarden does not pass a Gemini tool-call, turn, step, retry, or equivalent cap; only a
configured reviewer timeout limits the run. Diffwarden also does not enable `--sandbox` by
default because Gemini sandboxing depends on provider-native local sandbox prerequisites; the
default read-only posture is the policy-restricted Plan Mode invocation.

OpenCode CLI receives the review prompt on stdin, adds transport-specific guidance to use the
embedded patch first, uses a generated low-tool `diffwarden-review-*` agent by default, and injects
`OPENCODE_CONFIG_CONTENT` with a generated agent that allows only `read`, `glob`, and `grep`
while denying every other tool permission unless the caller already supplied
OpenCode config through `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, or
selected `cliOptions.agent`. Diffwarden also sets `OPENCODE_PERMISSION` with the same tool
policy for the spawned process. Diffwarden does not inject an OpenCode step cap; only a
configured reviewer timeout limits the run. Set `cliOptions.agent` to use an existing
primary OpenCode agent.

OpenCode 1 loads a repository's plugins and MCP servers even with `--pure` and
`OPENCODE_DISABLE_PROJECT_CONFIG` (checked on 1.19.6), so reviews and model listing run from an
[empty directory](#empty-working-directory). Agents defined in the repository are therefore not
available to `cliOptions.agent`. Diffwarden refuses to run when `OPENCODE_CONFIG` or
`OPENCODE_CONFIG_DIR` points inside the repository.

OpenCode 2 (`@opencode/cli`, checked on 2.6.7) has no `--pure`, ignores `OPENCODE_PERMISSION`, and
allows every tool by default. Diffwarden detects it with `--version` and runs it with `--standalone`
and a generated agent that denies everything except `read`, `glob`, and `grep` in the repository.
Three settings cannot be combined with that and are refused: `cliOptions.agent`, an inherited
`OPENCODE_CONFIG_CONTENT`, and `effort` without a `model`, because OpenCode 2 sets effort as
`model#variant`. Other major versions are refused.

Grok CLI writes the prompt to a temp file and runs headless with JSON output,
`--permission-mode dontAsk`, `--tools read_file,grep,list_dir`, `--disallowed-tools` for
web/search-replace/write/shell/subagent surfaces, explicit allow rules for `Read` and `Grep`,
explicit deny rules for `Bash`, `Edit`, `Write`, `WebFetch`, and `MCPTool`,
`--sandbox read-only`, `--no-subagents`, `--no-memory`, and `--disable-web-search`. Grok adds
`search_tool` and `use_tool`, which reach MCP tools, to any allowlist, so both are denied by name.
Grok offers its full toolset when `--tools` holds a name it does not know; versions from 1.0.55 on
warn about it, and Diffwarden then discards the result. In a folder the user has trusted, Grok runs
the repository's hooks, MCP servers, plugins, and `.envrc`, so it runs from an
[empty directory](#empty-working-directory). The `read-only`
sandbox permits Grok's own `~/.grok` and temp writes but blocks repository writes for review
runs; the low-tool allowlist keeps the model on file read, directory listing, and grep search
tools. Grok 1.0.13 through 1.0.75 cannot start that sandbox when `/var/run/docker.sock` is a
symlink, as Docker Desktop makes it on macOS; `grok update` fixes it (checked with 1.0.116).
Diffwarden preflights the selected executable for these policy flags, except `--no-memory`,
which many versions accept but leave out of their help text, and does not pass
`--max-turns`; only a configured reviewer timeout limits the run.

SDK-backed families, including Droid and Copilot, can use `transport: "cli"` from config.
`cliOptions.executable` can point at non-standard CLI installs, such as local `pi`, `droid`,
`copilot`, or `agy` binaries. Droid SDK reviewers use `sdkOptions.executable`, with
`cliOptions.executable` kept as a legacy fallback. CLI auth is delegated to the underlying
executable, so live runs require each tool to be logged in or configured through its own
environment variables.

Antigravity uses `agy --print` because `agy` print mode expects the prompt as the flag value.
Diffwarden stores the full assembled review prompt in a temporary file and passes a short print
prompt telling `agy` to read that file, keeping the diff out of process argv while preserving
print-mode behavior. Review runs use `--sandbox` and a temporary `HOME`/`USERPROFILE` with an
isolated `~/.gemini/antigravity-cli/settings.json`; Windows `HOMEDRIVE` and `HOMEPATH` are
removed from the child environment so they cannot point back to the real profile. If the source
Antigravity profile has valid settings, Diffwarden copies only the ones that select the model and
account (`model`, `modelProvider`, `customModelsConfig`, `customModels`, `gcp`, `orchestrator`, and
`useG1Credits`) and then writes the review policy: `toolPermission` is `strict`,
terminal sandboxing is enabled, the artifact review policy asks for review, MCP config is empty,
and permissions deny `write_file(*)`, `command(*)`, `unsandboxed(*)`, `read_url(*)`,
`execute_url(*)`, `download_url(*)`, and `mcp(*)`.
The temporary profile allows `read_file(*)`, disables non-workspace access, and trusts only the
reviewed repository plus a dedicated temp prompt directory for that run. `agy` runs from that
prompt directory, while the isolated home used for copied Antigravity auth identity files is a
separate sibling directory outside both the process cwd and trusted roots, so reviewer file reads
cannot inspect copied credentials. If the temp home would resolve inside the reviewed repository,
Diffwarden fails closed before copying credentials; the same fail-closed rule applies when the
source Antigravity `.gemini` directory is already inside the reviewed repository. Malformed
source settings are ignored and replaced by the generated review profile. Diffwarden uses the same
native roots for `--add-dir` and `trustedWorkspaces` so Windows drive-specific paths remain
distinct. Review runs do not inherit
permissive user settings such as `always-proceed`; explicitly sanitized home
environment variables, including an explicit child environment with no home path, are respected
and do not fall back to host credentials. Preflight requires `agy --version` to report `1.1.18`
or newer: 1.1.9 added `--disable-slash-commands`, and 1.1.18 stopped the prompt flag from swallowing
the flags after it.

`agy --print` runs hooks from the repository as shell commands without a trust prompt, and its
sandbox and permission settings do not cover them
([google-antigravity/antigravity-cli#1400](https://github.com/google-antigravity/antigravity-cli/issues/1400)).
It has no option to turn them off, and starting in another directory does not help because it also
reads them from every added directory. Diffwarden therefore refuses to run Antigravity when the
reviewed repository, or a parent directory `agy` searches, holds config it could execute: hooks, MCP
servers, plugins, custom agents, or Python workflows in `.agents`, `_agents`, `.agent`, or `_agent`,
or a `.gemini/config.json`. Rules, skills, and Markdown workflows are allowed. Use another reviewer
for such a repository. The check runs just before `agy` starts, so config added after that moment
is not caught.

Antigravity keeps its login in the system keychain, or in
`~/.gemini/antigravity-cli/antigravity-oauth-token` where there is none. Diffwarden copies the token
file into the isolated home and, on macOS, links the user's `Library/Keychains` directory there so
`agy` can find its login. From 1.5.28 on it asks `agy login --status` before the review and reports
a missing login as an auth error. Discovery reports a keychain login as unverified.

Claude CLI transport uses the same `sdkOptions.authMode` values as the Claude SDK adapter.
In `auto` mode, Diffwarden checks the selected Claude executable for logged-in Claude Code
auth with Anthropic API credentials removed, then removes those credentials from the actual
`claude -p` run when local Claude Code auth is available. The invocation uses
`--tools Read,Grep,Glob` as the built-in allowlist, matching `--allowedTools` for approval under
`--permission-mode dontAsk`, and `--disallowedTools` for write, shell, web, skill, agent, and
workflow surfaces. It also passes `--no-session-persistence`, an empty `--setting-sources`,
`--strict-mcp-config` with an empty MCP config file, `--disable-slash-commands`, and
`--no-chrome`, plus the read limit through `--settings` and `--add-dir`. Claude CLI preflight
verifies that the selected executable supports these policy
flags. Prompts and results always use stream-json, because verbatim prompts require it.
`--max-turns` is passed only when `maxTurns` is configured.

Capability metadata is conservative. Cursor CLI and OpenCode CLI currently report
prompt-only read-only behavior when hard enforcement is not proven. Antigravity CLI reports
tool-restricted behavior because Diffwarden supplies an isolated strict permissions profile and
refuses repositories whose config `agy` would execute outside its permission engine, but the
guarantees still depend on Antigravity's settings and permission engine.

CLI model and effort metadata is conservative. Diffwarden records requested and resolved fields
for values it explicitly passes, including provider-qualified model strings such as
`openrouter/anthropic/claude-sonnet`. Effort mappings follow the invocation arguments: Claude
maps `minimal` to `low` and passes `low` through `max` verbatim on the CLI transport (the SDK
transport resolves `xhigh`/`max` against the model catalog at preflight); Droid maps
`minimal` to `low`; Copilot, Droid, and Pi send `max` only for models that support it and lower it
otherwise, while Codex passes `max` through verbatim — a distinct native level above `xhigh` in
current codex-cli; models that do not advertise it reject the value with Codex's
own error rather than being silently downgraded. Grok receives every level as its own tier, with
`off` as `none`. When the model does not offer the level, Grok exits before contacting it and lists
the ones it accepts; Diffwarden then retries `minimal` with the lowest, `max` with the highest, and
`off` with the model's default, and records what was used. Other levels keep Grok's error. Codex,
Pi, OpenCode, Gemini, and Cursor otherwise record exact requested values where those overrides are supported.
If stdout contains stable JSON or JSONL runtime fields such as `model`, `modelId`,
`reasoningEffort`, or `model_reasoning_effort`, those provider-observed values replace the
deterministic resolved values. Droid CLI stdout does not currently include these fields, so
Diffwarden uses the returned `session_id` to read Droid's local session settings file when it is
available, including a fallback session-id lookup under `~/.factory/sessions` when the project
path encoding differs. Droid session settings are fallback resolution evidence when Diffwarden
did not already select a model or effort. When no explicit runtime model field is present,
Claude CLI reports the model named by its assistant messages; Diffwarden strips display-only
formatting such as a trailing context-window suffix before reporting it. Pi CLI reports the runtime model in assistant message records. Claude and Pi CLI
values are runtime-result evidence, not startup configuration proof.
Diffwarden does not infer effort for Claude or Pi CLI unless the CLI emits an explicit runtime
effort field. Gemini remains supported for enterprise and paid API-key users. Google stopped serving
Gemini CLI to free, Pro, and Ultra logins on June 18, 2026 in favor of Antigravity CLI, so a saved
Google login does not prove that reviews work, and discovery reports it as unverified. New
runtime-metadata extraction work should not build additional Gemini-specific behavior. Antigravity
accepts `--model` and `--effort`. `low`, `medium`, and `high` work on every supported version; `max`
needs 1.2.11, and `xhigh` and `off` (sent as `none`) need a newer build, which Diffwarden reads from
`agy --help`. `minimal` is rejected.

### Empty working directory

Gemini, Grok, and OpenCode can run commands that the current directory configures: hooks, MCP
servers, plugins, or tool-discovery commands. None of them has a flag that turns all of this off,
and Grok and Gemini do it without asking in a folder the user has trusted before. Diffwarden starts
these engines in an empty temporary directory and gives them the repository by absolute path, so
the reviewed code is never loaded as engine config. The prompt names the repository root and tells
the reviewer to read the applicable `AGENTS.md` files itself. A temp directory inside the reviewed
repository would defeat this, so Diffwarden refuses to run these engines when `TMPDIR` points there.

### Stream-mode research caveats

These notes come from the July 2026 stream-debug research behind
[ADR 0004](./adr/0004-reviewer-debug-output-activity-sink.md). They matter when adding or
changing a native stream mode for `--debug-reviewer-output`.

- **Grok** spells its stream value `--output-format streaming-json`, not `stream-json`.
  `grok --help` lists `plain, json, streaming-json`; a probe that only looks for `stream-json`
  fails. The `end` event carries usage and session fields but no answer text, so the json
  envelope is rebuilt from the concatenated `text` deltas. `thought` deltas are reasoning and
  are dropped.
- **Gemini** `--output-format stream-json` was never live-verified: the schema (`init`,
  `message`, `tool_use`, `tool_result`, `error`, `result`) was read from the installed 0.50.0
  bundle while the CLI was logged out. The terminal `result` event has only `status`, `stats`,
  and an optional `error`, so final text must be accumulated from assistant `message` content
  deltas, resetting the accumulator on each `tool_use`, and a `{session_id, response, stats,
  error}` envelope synthesized. Skip the echoed `role: "user"` message (the full prompt) and
  tolerate a non-JSON preamble line on auth failure. Probe with stdin closed, because an
  unauthenticated CLI prints an interactive OAuth prompt that consumes piped stdin. An invalid
  `--output-format` value fails yargs validation with exit code 42 before any auth or spend.
  This work was dropped in July 2026 once Gemini CLI became enterprise-only; re-capture live
  runs (trivial and tool-using) before reviving it.
- **Antigravity** support probes must be help-text only, never an argument-validation run.
  In print mode `agy` does not reject unknown flags: it folds them into the prompt and starts
  a paid, tool-executing agent run. Debug capture therefore tails the transcript JSONL at
  `$HOME/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
  under the isolated home. That path is undocumented internal surface and may change; the
  `thinking` field on `PLANNER_RESPONSE` events is chain-of-thought and is dropped.

## Live Test Controls

Inspect local tool availability:

```bash
pnpm live:doctor
```

`live:doctor` resolves CLI executables using explicit `DIFFWARDEN_LIVE_*_EXECUTABLE`
environment overrides first, then matching executable-backed Diffwarden reviewer config, then
adapter defaults.
Each row reports the source so stale PATH shims are easier to distinguish from configured
executables. For Antigravity, prefer a real `agy` CLI path such as `/Users/auro/.local/bin/agy`
over a shim that points into the macOS app bundle.
The Droid doctor rows are transport-specific: use `DIFFWARDEN_LIVE_DROID_SDK_EXECUTABLE` for
the SDK row and `DIFFWARDEN_LIVE_DROID_CLI_EXECUTABLE` for the CLI row.

Set `INTEGRATION_DISABLE` with any SDK names that should remain disabled during broader
live test runs.

```bash
INTEGRATION_DISABLE=cursor,claude,pi
```

Restrict live CLI adapter tests to a subset with `DIFFWARDEN_LIVE_CLI`.

```bash
DIFFWARDEN_LIVE_CLI=codex,claude,gemini DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:cli
DIFFWARDEN_LIVE_CLI=copilot DIFFWARDEN_ALLOW_MODEL_SPEND=1 pnpm test:live:cli
```

Override CLI executable paths with engine-specific variables when a binary is not on `PATH`.

```bash
DIFFWARDEN_LIVE_PI_EXECUTABLE=/Users/auro/.local/share/mise/installs/npm-earendil-works-pi-coding-agent/latest/bin/pi
DIFFWARDEN_LIVE_PI_MODEL=anthropic/claude-sonnet-5-6
DIFFWARDEN_LIVE_COPILOT_EXECUTABLE=/Users/auro/.local/bin/copilot
DIFFWARDEN_LIVE_DROID_CLI_EXECUTABLE=/Users/auro/.local/bin/droid
DIFFWARDEN_LIVE_DROID_SDK_EXECUTABLE=/Users/auro/.local/bin/droid
DIFFWARDEN_LIVE_DROID_MACHINE_ID=YOUR_DROID_COMPUTER_ID
DIFFWARDEN_LIVE_ANTIGRAVITY_EXECUTABLE=/Users/auro/.local/bin/agy
```

Run built-binary e2e smoke tests against selected reviewers with:

```bash
DIFFWARDEN_ALLOW_MODEL_SPEND=1 DIFFWARDEN_LIVE_E2E_REVIEWERS=copilot pnpm test:live:e2e
DIFFWARDEN_ALLOW_MODEL_SPEND=1 DIFFWARDEN_LIVE_E2E_REVIEWERS=codex,claude pnpm test:live:e2e
```

The e2e harness uses CLI transports through a temporary config file and honors the same
per-reviewer live overrides as the CLI adapter harness:

```bash
DIFFWARDEN_ALLOW_MODEL_SPEND=1 DIFFWARDEN_LIVE_E2E_REVIEWERS=droid DIFFWARDEN_LIVE_DROID_EFFORT=low pnpm test:live:e2e
```
