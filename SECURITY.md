# Security Policy

Only the latest release of diffwarden is supported with security fixes.

Report vulnerabilities privately via GitHub's "Report a vulnerability" flow on the repository's [Security tab](https://github.com/aurokin/diffwarden/security). Do not open public issues for security reports.

## Reviewing code you do not trust

Diffwarden treats the reviewed repository as untrusted, including its agent configuration and its `diffwarden.config.json`. A project config cannot choose programs, servers, or credentials; see [what a project config may set](./docs/configuration.md#what-a-project-config-may-set). `DIFFWARDEN_TRUST_PROJECT_CONFIG=1` lifts that limit, so do not set it where you review outside contributions.

Reviewers are read-only, but how strictly depends on the engine. In particular, the Pi CLI's read tools can open files outside the repository. See [`docs/features.md`](./docs/features.md) before you review hostile code on a machine that holds secrets.
