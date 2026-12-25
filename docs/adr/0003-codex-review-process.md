# Codex review process and instruction delivery

Status: accepted, September 4, 2026.

## Decision

Adapt Codex's detached review-agent inspection process into Diffwarden's fresh,
ephemeral, schema-constrained app-server turn. Deliver the stable review contract as
developer instructions and the resolved target, focus, provenance, and patch as user
input. Preserve Codex's model-specific base instructions.

This is an adaptation of the detached review process, not a native detached request.
Existing native-inline review remains an explicit option. No extra model call or prose
translation stage is introduced.

## Evidence

The original rubric port used Codex `462deb0426bf` on May 28. This refresh inspected
stable `rust-v0.153.4`, including:

- `codex-rs/skills/src/assets/samples/review-agent/SKILL.md`, introduced July 14 by
  `83a4187837`: whole-diff inspection, surrounding code, tests and callers, and no
  recursive delegation.
- `codex-rs/prompts/templates/review/rubric.md`, updated July 21 by `81de4f251c`:
  applicable repository rules and verified attribution in findings.
- `codex-rs/app-server/src/request_processors/turn_processor.rs`: detached review
  clones the server configuration and invokes an agent with a history fork. It does
  not reliably inherit the parent thread's requested model, instructions, and restrictions.
- `codex-rs/ext/agent/src/lib.rs`: the detached invocation does not supply a final
  output schema. The bundled skill requests prose.

Schema generation using the published 0.153.4 binary confirmed that `review/start`
accepts only `threadId`, `target`, and `delivery`. `turn/start` exposes `outputSchema`,
and `thread/start` exposes `developerInstructions` and `ephemeral`.

A separate read-only source review confirmed these blockers before implementation.
An ephemeral parent's suitability for the native persisted-history fork was not
proven; the chosen integration does not depend on that behavior.

## Product constraints

The supplied patch remains authoritative. Project rules cannot override read-only
behavior, review scope, or the output schema. Reviews inspect test source but do not
execute tests, builds, health checks, services, or other agents. They complete without
clarification questions and omit unsubstantiated findings.

Completed review output takes precedence over streamed progress. Async questions and
commentary do not replace the final answer. Cancellation interrupts the review's own
thread before disconnecting, including when using a shared daemon. Monitoring failure
explanations are preserved without automatically continuing the turn.

## Tradeoff and validation

The adaptation retains one-call structured output, bounded scope, and existing
configuration. It does not automatically load future revisions of the upstream skill.
Review-source revision, tested runtime, and selected model are separate maintenance
facts; an installed CLI version is not the rubric's version.

Credential-free tests cover instruction delivery, output schema, async/final ordering,
shared-server cancellation, and failure explanations. Source compatibility and these
tests do not establish equivalent review quality to native detached review. Live model
acceptance remains opt-in and must be reported separately.

## Update, December 24, 2026

Rechecked against codex-cli 0.177.3 and 0.180.0 and upstream source `c17c32572f`. The decision
above stands. These parts of it are out of date:

- Upstream removed detached review delivery in `26ad281fd1`. Diffwarden never called it, and
  the rubric and `review-agent` skill it was adapted from are unchanged since 0.153.4.
- `thread/start` no longer has `persistExtendedHistory`, and the read-only sandbox policy no
  longer has `access`. Diffwarden stopped sending both.
- Disabling the `multi_agent` feature no longer removes subagents. `agents.enabled = false`
  does, as long as `multi_agent_v2` is also off. Every Codex path now sets both.

Reviews also stopped sharing the user's Codex home by default. When that home trusts a
repository, Codex launches the repository's `.codex` MCP servers outside the sandbox, which
breaks the read-only promise. The options were:

- `trust_level = "untrusted"` for the repository: blocks the servers but drops `AGENTS.md`.
- `--ignore-user-config` with settings passed as `-c` arguments: exposes inline provider
  credentials in process listings, and resolves relative paths against the reviewed repository.
- A temporary `CODEX_HOME` with an allowlist of settings and no trust entries: keeps
  `AGENTS.md`, auth, and custom providers.

The CLI transport and the app-server default use the temporary home. Logins stored in the OS
keyring are tied to the home's path, so the CLI transport falls back to `--ignore-user-config`
for those. Shared app-server modes remain as explicit options; there Diffwarden disables the
repository's MCP servers by name for its own thread.

`test/live/codex-isolation.test.ts` checks this against a real binary, a hostile repository,
and a local fake API, without model spend.

The review contract was also shortened by about 40%, dropping repeated rules and tone advice that
current models do not need. On three commits of this repository, the shorter contract found at
least as much as the old one: Codex (`gpt-6.3-astra`, one run each) reported 13 findings against
12, and Claude (`opus`, two runs each) 7 against 7. This is a small sample.
