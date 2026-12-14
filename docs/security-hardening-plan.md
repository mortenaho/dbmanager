# Security Hardening Plan

This document tracks the security work for
`feature/security-architecture-hardening`.

## Confirmed source-level risks

- [ ] Replace plaintext saved connection passwords with OS credential vault.
- [ ] Audit AI provider API-key persistence and move secrets to the same vault.
- [ ] Migrate existing plaintext secrets safely and remove them from JSON/settings.
- [ ] Define and test a restrictive production Content Security Policy.
- [ ] Review all Tauri capabilities and plugin permissions for least privilege.
- [ ] Review file read/write commands for path scope and user-consent boundaries.
- [ ] Review query execution, cancellation, transaction and backup safety paths.
- [ ] Ensure logs and history never include passwords, API keys or sensitive
      connection strings.

## Architecture work

- [ ] Split Tauri command handlers by feature.
- [ ] Keep command handlers thin and move orchestration into services.
- [ ] Split the frontend application component by responsibility.
- [ ] Preserve command names and serialized contracts during refactoring.
- [ ] Add regression tests before moving behavior.

## Quality gates

- [ ] Rust formatting and tests pass.
- [ ] Frontend type-check and production build pass.
- [ ] SQL unit tests pass.
- [ ] Database integration tests pass for SQL Server, PostgreSQL and MySQL.
- [ ] Packaged Tauri app passes CSP, IPC, Monaco and file-dialog smoke tests.
- [ ] No new dependency is added without reviewing platform support, license,
      maintenance status and lockfile impact.

## Execution notes

The initial review is static. A task is complete only after its implementation,
tests and verification evidence are committed. A checklist item must not be
marked complete based on documentation alone.
