# Reviewer Feature Matrix

This matrix summarizes currently supported reviewer capabilities in Diffwarden. The
code-owned source of truth is `src/adapters/capabilities.ts`; this page describes
Diffwarden's adapter behavior, not every feature exposed by the underlying vendor tool.
All adapter paths are expected to preserve Diffwarden's shared Codex-derived review
rubric, parsing behavior, validation path, and human/agent/JSON/NDJSON output contract.

Legend:

- `yes`: supported by Diffwarden for that adapter path.
- `no`: not supported by Diffwarden for that adapter path.
- `n/a`: not applicable.
- `enforced`: Diffwarden uses a native read-only/sandbox/spec mode.
- `tool-restricted`: Diffwarden restricts available tools to read-oriented tools.
- `prompt-only`: Diffwarden asks for read-only review behavior, but hard enforcement is not
  proven for that adapter path.

For the cross-transport tool policy, including the rule that optional configured reviewer
timeouts are the only Diffwarden-owned run-level circuit breaker instead of tool-call or step
caps, see
[`adapters.md`](./adapters.md#tool-policy-guidelines).

## Reviewer Selection

| Reviewer spec | Engine | Default transport | Alternate transport | Default executable | Default model |
| --- | --- | --- | --- | --- | --- |
| `fake` | Built-in fake reviewer | n/a | n/a | n/a | n/a |
| `codex` | Codex CLI/app-server | CLI | APP-SERVER | `codex` | CLI default |
| `claude` | Claude Agent SDK | SDK | CLI | `claude` for CLI/local auth | `sonnet` |
| `cursor` | Cursor SDK | SDK | CLI | `cursor-agent` for CLI | `composer-2.5` |
| `pi` | Pi Coding Agent SDK | SDK | CLI | `pi` for CLI | first authenticated Pi model |
| `droid` | Factory Droid SDK | SDK | CLI | `droid` | Droid default |
| `copilot` | GitHub Copilot SDK | SDK | CLI | `copilot` | CLI default |
| `gemini` | Gemini CLI | CLI | no | `gemini` | CLI default |
| `opencode` | OpenCode CLI | CLI | no | `opencode` | CLI default |
| `grok` | Grok CLI | CLI | no | `grok` | CLI default |
| `antigravity` | Antigravity CLI | CLI | no | `agy` | CLI default |

SDK-backed reviewers can opt into CLI transport from config:

```json
{
  "reviewers": [
    {
      "id": "claude-cli",
      "engine": "claude",
      "transport": "cli"
    }
  ]
}
```

## Capability Matrix

| Adapter path | Model override | Effort override | Capture mode | Read-only capability | Auth/preflight behavior |
| --- | --- | --- | --- | --- | --- |
| `fake` | no | no | native structured | enforced | no external auth |
| `codex` CLI | yes | yes | native structured | enforced | executable preflight; CLI owns auth |
| `codex` APP-SERVER | yes | yes | native structured; text in native review mode | enforced | executable and Codex auth preflight; temporary `CODEX_HOME` by default or shared `CODEX_HOME` with `auto`, `attach`, or `launch` |
| `claude` SDK | yes | yes | native structured with text fallback | tool-restricted | SDK load, auth, and model preflight |
| `claude` CLI | yes | yes | native structured | tool-restricted | executable preflight; CLI owns auth |
| `cursor` SDK | yes | yes | text | tool-restricted | SDK load, `CURSOR_API_KEY`, model preflight, and Cursor review-control metadata |
| `cursor` CLI | yes | no | text | prompt-only | executable preflight; CLI owns auth |
| `pi` SDK | yes | yes | terminating tool call | tool-restricted | SDK load and environment-backed model preflight |
| `pi` CLI | yes | yes | JSONL/text | tool-restricted | executable preflight; CLI owns auth |
| `droid` SDK | yes | yes | native structured with text fallback | enforced | SDK load, executable check, `FACTORY_API_KEY` required |
| `droid` CLI | yes | yes | JSON/text | enforced | executable preflight; CLI owns auth |
| `copilot` SDK | yes | yes | native structured with text fallback | tool-restricted | SDK load, review tools, and login lookup; Copilot runtime owns auth |
| `copilot` CLI | yes | yes | JSONL/text | tool-restricted | executable preflight; CLI owns auth |
| `gemini` CLI | yes | no | JSON/text | tool-restricted | executable preflight; CLI owns auth |
| `opencode` CLI | yes | yes | JSONL/text | prompt-only | executable preflight; CLI owns auth |
| `grok` CLI | yes | yes | JSON/text | enforced | executable preflight; CLI owns auth |
| `antigravity` CLI | yes | yes | text | tool-restricted | executable preflight; CLI owns auth |

## Adapter Notes

| Adapter path | Notes |
| --- | --- |
| `codex` CLI | Runs `codex exec` with read-only sandboxing, ephemeral execution, an output schema file, and `web_search = "disabled"` by default. Diffwarden uses this path instead of `codex review` because `codex exec` exposes the JSON-schema contract needed by the shared parser. It runs with a temporary `CODEX_HOME`, so a trusted repository's `.codex` MCP servers, hooks, and config do not load while its `AGENTS.md` does. This path is sandbox-enforced, not small-tool allowlisted. |
| `codex` APP-SERVER | Opt-in transport that starts a stdio app-server with a temporary `CODEX_HOME` for each review. Structured mode is the default review path and keeps Diffwarden's schema contract. Reviews remain ephemeral and read-only with approval escalations denied, `web_search = "disabled"` by default, no client dynamic tools, and optional experimental native `review/start` mode. Native mode is text-only for Diffwarden artifacts and reports effective web search as disabled because Codex disables web search inside the review task. `appServerOptions.mode` can instead select a shared app-server (`auto`, `attach`, `launch`) that uses your whole Codex home; use it only for repositories you trust. Every mode disables subagents, goals, sleep, user questions, and hooks. This path is sandbox-enforced, not small-tool allowlisted. |
| `claude` SDK | Uses `@anthropic-ai/claude-agent-sdk`, restricts built-in tools to `Read`, `Grep`, and `Glob`, pairs those tools with `allowedTools` and `permissionMode: "dontAsk"`, disables settings/MCP/session persistence with strict empty MCP config, confines reads to the repository, stops if Claude Code offers any other tool, and can reuse local Claude Code auth when no `ANTHROPIC_API_KEY` is present. |
| `claude` CLI | Uses `claude -p` with `--tools Read,Grep,Glob`, matching `--allowedTools`, disallowed write/shell/web/broad-agent tools, `--permission-mode dontAsk`, no session persistence, disabled slash commands, strict empty MCP config, and JSON schema output. It confines reads to the repository and stops if Claude Code offers any other tool. |
| `cursor` SDK | Uses `@cursor/sdk` in local plan mode with sandbox enabled, auto-review enabled, empty setting sources, no MCP servers, and an ephemeral JSONL local store. Effort is sent through the model's catalog parameter; unsupported levels fail, and models without an effort parameter report it as ignored. The SDK tool allowlist enables only `read`, `grep`, `glob`, and `ls`. |
| `cursor` CLI | Uses `cursor-agent -p` with JSON output, an empty temporary workspace with the repository added through `--add-dir` so repository hooks do not run, plan mode, sandbox enabled, and trusted headless execution. Diffwarden treats read-only as prompt-only because Cursor CLI print mode can still expose broad agent tools and the plan/sandbox behavior is provider-owned. |
| `pi` SDK | Uses a scoped Pi session with `read`, `grep`, `find`, `ls`, and a terminating `review_output` custom tool. Extensions, prompts, themes, and context files are not loaded. |
| `pi` CLI | Uses print JSON mode, disables sessions, extensions, skills, prompt templates, themes, and context files, ignores project files under `.pi` or refuses the review when Pi cannot, and restricts tools to `read`, `grep`, `find`, and `ls`. |
| `droid` SDK | Uses Factory Droid spec interaction mode, autonomy off, JSON-schema output, an explicit `Read`/`Glob`/`Grep`/`LS`/`ExitSpecMode` tool allowlist, folder trust or refusal for repository `.factory` hooks and MCP servers, optional `sdkOptions.machineId`, and Diffwarden session tags. SDK sessions still appear in Factory session history. |
| `droid` CLI | Uses `droid exec --use-spec`, default read-only autonomy, JSON output, an explicit `read-cli`/`glob-search-cli`/`grep_tool_cli`/`ls-cli`/`exit-spec-mode` tool allowlist verified with `--list-tools`, folder trust or refusal for repository `.factory` hooks and MCP servers, Diffwarden session tags/log group IDs, and model/effort flags where provided. This is the recommended Droid path for routine reviews. |
| `copilot` SDK | Uses `@microsoft/copilot-sdk` in empty mode, in a separate runtime process, with a run-scoped Copilot home that stages only auth state plus empty MCP config, config discovery/custom instructions/MCP/apps/extensions/skills/hooks/plugins disabled, repo-hook override env scrubbed, source-qualified `builtin:view`/`builtin:grep`/`builtin:rg`/`builtin:glob` available tools checked against the running session, matching write/shell/web/delegation exclusions, and a permission handler that approves read requests in the repo plus Copilot's run-scoped tool-output temp directory and rejects other permission kinds. The SDK path waits for `session.idle` instead of `sendAndWait`'s default timeout. |
| `copilot` CLI | Uses `-p/--prompt` for non-interactive JSONL output with a short instruction that points to a run-scoped prompt file, adds only the prompt directory and a run-scoped tool-output temp directory with `--add-dir`, uses a run-scoped `HOME`/`COPILOT_HOME`, scoped Windows AppData paths, and an isolated `GH_CONFIG_DIR` that copies Copilot auth state plus GitHub CLI `hosts.yml`, requires the resolved executable to live outside the reviewed workspace, passes `--available-tools view,grep,rg,glob`, matching exclusions for write/edit/shell/web/delegation tools, disabled built-in/repo-configured MCP/custom instructions/ask-user/remote, scrubbed `COPILOT_ALLOW_ALL`, Node loader env, and repo-hook override env, and `--allow-all-tools` only because Copilot requires it for non-interactive mode and documents that availability filters still bound the exposed tools. |
| `gemini` CLI | Uses JSON output, plan approval mode, a generated all-modes policy/admin policy allowing only `read_file`, `list_directory`, `glob`, and Gemini grep names (`grep_search` plus legacy alias `search_file_content`), an MCP allowlist that matches no server, disabled extensions, isolated session trust for headless startup, and an empty working directory so repository settings are not loaded. |
| `opencode` CLI | Uses `opencode run --pure`, stdin prompt input, provider-qualified model support, effort mapped to variant, a generated low-tool `diffwarden-review-*` agent, and an `OPENCODE_PERMISSION` policy that allows only `read`, `glob`, and `grep` by default. OpenCode 2 is detected and run with `--standalone` and an equivalent generated agent. Both run from an empty directory so repository plugins and MCP servers are not loaded. It remains marked prompt-only until hard read-only enforcement is proven. |
| `grok` CLI | Uses JSON output, `--permission-mode dontAsk`, `--tools read_file,grep,list_dir`, matching read/search allow rules, deny rules for shell/edit/write/web/MCP, `--sandbox read-only`, disabled subagents, disabled memory, and disabled web search. It runs from an empty directory so hooks and MCP servers of a trusted repository are not loaded. Diffwarden does not pass `--max-turns`; only an explicitly configured reviewer timeout limits the run. |
| `antigravity` CLI | Uses prompt-bearing print mode with a temp prompt file, sandbox mode, an isolated temporary Antigravity CLI settings profile, empty MCP config, strict tool permission, and deny rules for write, shell, unsandboxed, web, and MCP actions. Diffwarden refuses to run it on a repository with hooks, plugins, MCP config, or other config `agy` would execute. The profile keeps only the user settings that select the model and account, then sets the review policy so file reads are allowed only inside run-scoped trusted roots for the repository and prompt directory. `agy` runs from the prompt directory with `HOME`/`USERPROFILE` pointed at the isolated profile and Windows drive/path home variables removed; copied auth identity files live outside that cwd and outside trusted roots, with fail-closed handling if the temp home or source `.gemini` directory would resolve inside the repo. Model overrides are supported, as is every effort except `minimal` that the installed version offers. Slash commands are disabled. |

## Common Core Features

These features apply across adapter paths:

| Feature | Status |
| --- | --- |
| `uncommitted` targets | yes |
| `base:<branch>` targets | yes |
| `commit:<sha>` targets | yes |
| `custom:<text>` targets | yes |
| Diff-backed focus lanes | yes |
| Multiple reviewers in one run | yes |
| Reviewer sets from config | yes |
| Human review output | yes |
| Agent text output | yes |
| JSON output | yes |
| NDJSON event output | yes |
| Opt-in review history reports | yes |
| Finding validation | yes |
| Finding deduplication and attribution | yes |
| External review comment publishing | no |
| `--fail-on-findings` CI gating | yes |
| Opt-in finding verification (`--verify`) | yes |

## Target Behavior

Diff-backed targets (`uncommitted`, `base:<branch>`, and `commit:<sha>`) collect a patch,
populate `changed_files`, embed the patch in the reviewer prompt, and validate findings
against the changed files and changed-line ranges.

Patches do not depend on your Git configuration: external diff drivers, text conversion,
color, and custom path prefixes are ignored.

- `base:<branch>` compares `HEAD` with its merge base. When `HEAD` already contains commits from
  the branch's upstream that the local branch lacks, or the branch exists only on `origin`, the
  remote-tracking branch is used and reported as `base_comparison_ref`.
- `commit:<sha>` and `base:<branch>` fail with a fetch hint when a shallow clone lacks the
  history they need.
- `uncommitted` skips untracked nested Git repositories, and files Git cannot diff, and reports
  each one as a warning. An untracked symlink is reviewed as a link, not as what it points to.
- A submodule update is always part of the change, whatever `.gitmodules` says.
- Reviewers do not see the contents of files Git calls binary, which a `.gitattributes` entry or a
  single NUL byte can cause for ordinary code. A warning names those files, except common images,
  fonts, audio, and video. Files with unresolved merge conflicts get a warning too.
- A target without changes still runs, with a warning in the result.

Focused reviews add repeatable `--focus <text>` instruction lanes on top of one diff-backed
target. Diffwarden resolves the target once, reuses the same patch and changed-file metadata
for every lane, and keeps changed-line validation enabled. The normal overview lane runs by
default when focus lanes are present unless `--no-overview` or config disables it.

`custom:<text>` targets use the provided text as repository-scoped review instructions.
They still use the normal reviewer selection, preflight, output parsing, schema validation,
path validation, aggregation, human/agent rendering, and JSON artifact path. They skip diff
collection, patch embedding, `changed_files` population, and changed-line overlap
validation because there is no single target patch. Use `custom:<text>` for repository
audits; use `--focus` for scoped reviews of a specific diff.

## Finding Verification

`--verify` adds a second pass that asks a reviewer to disprove each finding, and labels the
finding with the verdict:

- `confirmed`: the verifier found the problem in the code.
- `rejected`: the verifier found concrete evidence against it.
- `unverified`: the verifier was unsure, gave no usable verdict, or failed.

With several reviewers, each finding goes to one that did not report it. With one reviewer, a
fresh session of the same reviewer checks it, which is weaker than an independent check.

Every finding stays in the output. Rejected findings are listed last with the reason, and do not
count toward `--fail-on-findings`. Unverified findings still count. The overall verdict and
confidence remain the reviewers' own.

Verification costs at most one more run per reviewer (per lane with `--focus`), each with a fresh
`--timeout` budget and, where configured, its own `maxBudgetUsd` cap. Reviews without findings
skip it. In JSON, each finding has a `verification`
object, and the artifact's `verification` array records each verifier run and its usage. Saved
reports list the combined findings with their verdicts as `verified_findings`.

A finding stays unverified when the verdict is unclear, gives no reason for a rejection, or cites a
different file or line range. Findings that point outside the repository are never sent to a verifier.

## CI Gating

`--fail-on-findings <P0|P1|P2|P3>` keeps the selected output mode, then exits `1`
when the final aggregated findings include a prioritized finding at or above the threshold.
For example, `--fail-on-findings P2` fails for P0, P1, and P2 findings but not P3 findings.
Findings without a `priority`, or rejected by `--verify`, do not trigger the gate.

## Discovery

`diffwarden reviewers discover` probes which of the reviewer paths above are usable on the
current host without running a review or spending model budget. The same capability registry
that backs this matrix owns the discovery probe targets and auth signals. See
[`adapters.md`](./adapters.md#reviewer-discovery) for per-engine probe behavior and
[`configuration.md`](./configuration.md#discovery--setup) for the discover/list/doctor split
and the `reviewers add` / `edit` / `remove` / `set` / `init --discover` setup flow.

## Debugging Reviewer Output

`--debug-reviewer-output` opts a review into capturing raw transport transcripts alongside
the normal artifact:

- Each CLI-transport reviewer artifact gains a bounded `debug_output` field with separate
  `stdout`/`stderr` transcripts, total byte counts, and per-stream truncation flags. Budget:
  256 KiB per stream per reviewer (retried runs share the budget, so the failing first
  attempt is preserved). Transports that cannot expose raw output simply omit the field.
- With `--ndjson`, bounded `reviewer_debug_output` events additionally stream while the
  reviewer runs (up to 8 KiB of text per event; a final event with `truncated: true` marks
  an exhausted stream budget). These events are non-authoritative and never affect results,
  validation, gating, exit codes, or the terminal-frame guarantee. Consumers must ignore
  unknown fields on NDJSON events; new optional fields are additive within a schema version.
- When both `--ndjson` and `--debug-reviewer-output` are set, adapters with a native stream
  output mode switch to it so debug events arrive live instead of at process exit: Cursor and
  Droid run with `--output-format stream-json` (support is probed first; CLIs without the mode
  silently stay on `json`, recorded as `debugStreamModeDropped` in reviewer metadata). Claude
  CLI always streams, so its debug output has this form in every mode. Stream events
  are rendered as compact one-line summaries — assistant text verbatim, tool activity as
  `[tool_use ...]`-style markers, reasoning/thinking content excluded — and the final
  review result is extracted from the stream so the artifact parses identically to
  non-stream runs. In stream mode the artifact's `debug_output.stdout` records those same
  summaries rather than the raw JSONL (which embeds reasoning content and would waste the
  bounded budget), so the artifact transcript matches the streamed events. Unparseable stream output degrades to raw passthrough; stream problems
  never fail the review. Without `--ndjson`, invocations are unchanged even when
  `--debug-reviewer-output` is set.
- Codex app-server reviewers capture debug output only in the default `stdio-isolated` mode:
  notification summaries in the same one-line format feed `debug_output.stdout` (completed
  agent-message deltas coalesced into live text blocks and reconciled with the authoritative
  completed text without duplication, other items as `[item:<type>]` markers, and server
  requests as `[request <method> -> <decision>]` notes; token usage and reasoning remain
  excluded), and the isolated child's stderr is teed raw into `debug_output.stderr`. The shared-server modes
  (`attach`/`auto`/`launch`) are asymmetric: they talk to a daemon over a socket, so there
  is no child stderr to tee, and event capture is withheld entirely — recorded as
  `debugOutputDropped: "shared-server-unverified"` in reviewer metadata — until thread
  scoping of shared-daemon notifications is verified against a live attach-mode capture.
- Antigravity reviewers have no machine-readable stdout mode, so with
  `--debug-reviewer-output` the adapter instead tails the transcript JSONL the CLI
  live-appends under the review's isolated home directory and renders the same one-line
  summaries (planner prose verbatim, tool activity as `[tool_use ...]` markers, the prompt
  echo and checkpoints as size markers, chain-of-thought excluded). This is a filesystem
  poll only — the invocation never changes — and it degrades silently if the transcript
  never appears (recorded as `debugOutputDropped: "transcript-unavailable"` in reviewer
  metadata). The raw stdout passthrough (the review text) is captured either way.
- Without the flag, artifacts and event streams are byte-identical to a run without it.

`--report-mode full` reports embed the artifact (including `debug_output` when opted in);
`--report-mode metadata` reports never do.
