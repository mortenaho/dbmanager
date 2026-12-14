# UX Polish Acceptance Checklist

## Default Value Assistant
- [ ] SQL Server suggestions validated against supported SQL Server versions.
- [ ] PostgreSQL suggestions validated against supported PostgreSQL versions.
- [ ] MySQL suggestions validated against supported MySQL versions.
- [ ] Suggestions filtered by data type.
- [ ] Custom expressions remain editable.
- [ ] Identity columns are handled safely.
- [ ] Applying a suggestion does not auto-save.
- [ ] Generated CREATE/ALTER scripts preserve the selected default.

## Object Explorer Context Menus
- [ ] Server, database, schema, folder, table, view, procedure, and function menus are reviewed.
- [ ] Actions are gated by engine capability.
- [ ] Right-click selects the target row.
- [ ] Escape and outside-click dismissal work.
- [ ] Menu positioning is clamped to the viewport.
- [ ] Keyboard focus and navigation work.
- [ ] Destructive actions confirm the exact target.
- [ ] Existing actions continue to call their original handlers.

## Regression
- [ ] SQL Server connection and Object Explorer.
- [ ] PostgreSQL connection and Object Explorer.
- [ ] MySQL connection and Object Explorer.
- [ ] Table Designer save and script generation.
- [ ] Existing query tabs and execution.
- [ ] TypeScript check.
- [ ] Unit tests.
- [ ] Production build.
- [ ] Manual GUI verification.
