# Default Value Assistant

## Intended UX

When a column is selected in Table Designer, show a compact assistant in the column-properties area. Keep the existing editable default-expression field; suggestions must never replace free-form entry.

Each suggestion should show:
- Human-readable name.
- SQL expression preview.
- Short explanation.
- Compatibility with the active database engine and column type.

Selecting a suggestion copies its expression into the column's default-value field. It does not save the table automatically.

## Suggested groups

- Common: no default, current timestamp, boolean true/false, numeric zero.
- Date/time: current date, current timestamp, engine-specific UTC timestamp.
- Text: empty string.
- Numeric: zero.
- Identifiers: engine-supported UUID/GUID generation.

## Compatibility rules

- SQL Server: use SQL Server expressions such as `GETDATE()`, `SYSUTCDATETIME()`, and `NEWID()` only for compatible types.
- PostgreSQL: use `CURRENT_DATE`, `CURRENT_TIMESTAMP`, `now()`, and `gen_random_uuid()` only when supported by the target server/version.
- MySQL: use `CURRENT_DATE`, `CURRENT_TIMESTAMP`, and supported UUID expressions; account for version-specific restrictions on expression defaults.

Do not assume every server version supports every expression. Prefer conservative expressions and clearly label version-sensitive suggestions.

## Acceptance criteria

- Switching the selected column updates the suggestions for its data type.
- Switching database engine updates the available expressions.
- Applying a suggestion changes only that column's draft default value.
- Existing custom expressions remain intact unless the user explicitly selects a replacement.
- Identity/auto-increment columns cannot receive a conflicting default.
- Suggestions are not emitted as executable SQL until the user saves or generates the schema.
