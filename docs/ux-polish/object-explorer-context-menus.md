# Object Explorer Context Menus

## Goal

Provide predictable, useful right-click menus for each Object Explorer node type. Keep actions grouped, labeled in plain language, and consistent with the active database engine.

## Node action matrix

### Connection / server
- New Query
- Connection Properties
- Refresh
- Disconnect

Only expose connection properties if an existing supported dialog/action is available.

### Database
- New Query
- New Table
- Generate Scripts
- Rename (only where supported)
- Backup (SQL Server only, when the current backup implementation supports it)
- Refresh

### Schema
- New Table
- New View / New Procedure only when supported by existing workflows
- Rename / Change Owner / Delete where supported
- Refresh

### Object folders
- New object action appropriate to the folder
- Refresh

### Table
- Design
- Select Top / First rows
- Edit Data only if a safe existing editor is available
- Script as CREATE
- Script as INSERT
- Script as CREATE and INSERT
- Rename
- Delete with confirmation
- Refresh

### View
- Select rows
- Script / Edit definition
- Rename or delete only if supported by the engine and existing implementation
- Refresh

### Stored procedure / function
- Script or edit definition
- Execute only if a parameter-aware execution workflow exists
- Rename / delete only when supported
- Refresh

### Column
- Copy name
- Generate SELECT snippet
- Inspect properties
- Do not show destructive actions unless the application has a safe implementation.

## Interaction requirements

- Right-click selects the row before opening its menu.
- Menu stays within the application viewport.
- Escape closes the menu; clicking outside closes it.
- Keyboard navigation and visible focus are supported.
- Separators distinguish object operations, scripting, and maintenance.
- Destructive actions require confirmation and identify the target object.
- Unsupported actions are omitted, not rendered as dead menu items.

## Current code entry point

The existing menu dispatcher is `onRowMenu` in `src/components/ObjectExplorer.tsx`. Extend this dispatcher and its action model rather than introducing a second competing menu implementation.
