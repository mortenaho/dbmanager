# DBManager UX Polish

This work continues on `feature/dbmanager-ux-polish`, based on `feature/ssms-inspired-ui`.

## Scope

1. Default-value assistant in Table Designer.
2. Context menus tailored to Object Explorer node types.
3. Preserve existing database-engine support and current Tauri IPC contracts.

## Current implementation findings

- The application entry point is `src/main.tsx`, which imports `src/App.tsx`.
- The active Table Designer is `src/components/TableDesigner.tsx`.
- Its current column properties include a plain `Default Value or Binding` input.
- The active Object Explorer is `src/components/ObjectExplorer.tsx`; it already has a context-menu implementation, but node-specific actions need completion and consistency.
- Do not edit the stale `src/app/App.tsx` path unless imports prove it is active.

## Implementation order

1. Build and test a typed, engine-aware default suggestion catalog.
2. Integrate suggestions into the selected-column properties without replacing the free-form input.
3. Improve context-menu action groups by node kind and engine capability.
4. Add keyboard behavior, dismissal, viewport clamping, and accessibility.
5. Run formatting, TypeScript checks, unit tests, and production build.
6. Manually verify SQL Server, PostgreSQL, and MySQL workflows before release.

## Safety constraints

- Suggestions are conveniences, not schema changes until the user applies and saves them.
- Never silently rewrite an existing default expression.
- Quote and escape identifiers using the existing engine-specific SQL generation layer.
- Hide or disable unsupported operations rather than showing actions that fail.
- Preserve current object selection, connection context, and refresh behavior.
