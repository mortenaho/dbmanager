# DBManager Architecture Review

## Scope

This review is based on the repository source at the start of
`feature/security-architecture-hardening`. It is a static review; no local
build, runtime test, database integration test, or security penetration test
has been executed.

## Current architecture

- Desktop shell: Tauri 2.
- Frontend: React 19, TypeScript, Vite 8 and Monaco Editor.
- Native backend: Rust.
- Database engines: SQL Server, PostgreSQL and MySQL.
- Backend entry points are registered in `src-tauri/src/lib.rs`.
- Database sessions are held in `DbState` and protected by Tokio mutexes.
- Database-specific operations live under `src-tauri/src/db`.
- Connection profiles are persisted by `src-tauri/src/profiles.rs`.
- The frontend has feature-oriented folders, but the main application
  orchestration still has a large component in `src/app/App.tsx`.

## Findings and priorities

### P0 — Protect saved credentials

`src-tauri/src/profiles.rs` serializes profiles to
`connections.json`. When `remember_password` is enabled, the password is
persisted as ordinary JSON text. The same risk must be checked for AI provider
API keys and any other secrets persisted in application settings.

Required direction:

1. Store secrets in the operating system credential vault (Windows
   Credential Manager, macOS Keychain, Linux Secret Service/libsecret).
2. Keep only a non-secret credential reference in the profile JSON.
3. Migrate legacy plaintext values once, then remove them from the JSON file.
4. Handle unavailable vault services without silently falling back to
   plaintext persistence.
5. Add migration, save, update, delete and failure-path tests.

### P0 — Define and verify the WebView security policy

`src-tauri/tauri.conf.json` currently sets `app.security.csp` to `null`.
A restrictive policy is required, but it must be derived from actual runtime
requirements (Monaco workers, Tauri IPC, asset protocol and AI provider
requests). Do not apply a guessed policy that breaks the editor or silently
allow broad remote script execution.

Required direction:

1. Inventory all script, worker, style, image and network origins.
2. Define separate development and production expectations where supported.
3. Enable a restrictive production CSP.
4. Verify Monaco workers, Tauri IPC, file dialogs and configured AI endpoints.
5. Add a release smoke test for the packaged application.

### P1 — Split backend command orchestration

`src-tauri/src/commands.rs` currently combines connection management,
database operations, scripts, file operations, query execution, profiles,
history and settings commands.

Suggested modules:

- `commands/connection.rs`
- `commands/query.rs`
- `commands/schema.rs`
- `commands/script.rs`
- `commands/profile.rs`
- `commands/history.rs`
- `commands/settings.rs`
- `commands/files.rs`

Keep Tauri command functions thin. Put reusable business logic in services
and preserve the existing public command names during the refactor.

### P1 — Reduce frontend application orchestration

`src/app/App.tsx` contains application-level state, keyboard handling,
connection lifecycle, query execution, tab lifecycle, file drag/drop and
window title updates.

Suggested extraction:

- application shell and layout
- connection/session state
- query tab state and lifecycle
- query execution controller
- keyboard shortcut registration
- file open/drop controller
- window title synchronization

Move one responsibility at a time and preserve behavior with regression tests.

### P1 — Improve test coverage

Existing SQL-focused tests cover completion, dialect-specific behavior and
table-design SQL generation. Extend coverage to:

- profile secret migration and redaction
- query cancellation and connection lifecycle
- SQL safety guard edge cases
- backup/restore script generation
- schema introspection per database engine
- frontend state transitions and error paths

### P2 — Performance and reliability

Measure before optimizing. Establish repeatable baselines for:

- startup time and idle memory
- large result-set rendering
- autocomplete latency on large schemas
- metadata refresh and connection recovery
- backup/script generation on large databases

Use bounded result rendering, cancellation, pagination and metadata caching
where measurements justify them. Avoid caching credentials or sensitive query
data unnecessarily.

## Acceptance criteria

- No saved database password or AI API key is stored as plaintext.
- Production CSP is restrictive and verified against packaged builds.
- Backend command modules have clear responsibilities without changing
  command contracts.
- Frontend orchestration is split into focused modules without regressions.
- Security-sensitive and database-specific behavior has automated tests.
- Build, lint/type-check and test commands pass in CI.
- Each change is independently reviewable and documented.
