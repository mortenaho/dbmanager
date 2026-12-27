import { columnSql, diagramToSql, qualify, type DbmlModel, type DbmlTable } from "./dbml";
import { quoteIdent, type ColumnInfo, type EngineKind } from "../types";

export type Snapshot = Map<DbmlTable, ColumnInfo[]>;
type Change = { label: string; risk: "Add" | "Review" | "Destructive" | "Manual"; sql: string };

export function migration(model: DbmlModel, engine: EngineKind, snapshot: Snapshot, mappings: Record<string, string>) {
  const changes: Change[] = [];
  const drops: Change[] = [];
  const pending: { id: string; label: string; candidates: string[] }[] = [];
  const q = (name: string) => quoteIdent(engine, name);
  for (const table of model.tables) {
    const target = qualify(engine, table.schema, table.name);
    const live = snapshot.get(table);
    if (!live) {
      changes.push({ label: "Create " + target, risk: "Add", sql: "" });
      continue;
    }
    const extra = live.filter(c => !table.columns.some(d => d.name === c.name));
    const used = new Set<string>();
    for (const col of table.columns) {
      const label = target + "." + q(col.name);
      const prefix = "ALTER TABLE " + target;
      let old = live.find(c => c.name === col.name);
      if (!old && extra.length) {
        const choice = mappings[label];
        pending.push({ id: label, label, candidates: extra.map(c => c.name) });
        if (!choice) continue;
        if (choice !== "add") {
          old = extra.find(c => "rename:" + c.name === choice);
          if (!old || used.has(old.name)) throw new Error("Choose a distinct source for " + label);
          used.add(old.name);
          const literal = (s: string) => "N'" + s.replace(/'/g, "''") + "'";
          changes.push({ label: "Rename " + old.name + " → " + label, risk: "Review",
            sql: engine === "mssql" ? "EXEC sp_rename " + literal(target + "." + q(old.name)) + ", " + literal(col.name) + ", 'COLUMN';"
              : prefix + " RENAME COLUMN " + q(old.name) + " TO " + q(col.name) + ";" });
        }
      }
      if (!old) {
        changes.push({ label: "Add " + label, risk: col.pk || col.notNull || col.increment ? "Review" : "Add",
          sql: prefix + " ADD " + columnSql(engine, col, true) + ";" });
        continue;
      }
      const typeChanged = old.dataType.toLowerCase() !== col.type.toLowerCase();
      const required = col.notNull || col.pk;
      const nullChanged = old.nullable === required;
      if (old.primaryKey !== col.pk) changes.push({ label: "Primary key: " + label, risk: "Manual", sql: "" });
      if (!typeChanged && !nullChanged) continue;
      const alter = prefix + " ALTER COLUMN " + q(col.name);
      const statements: string[] = [];
      if (engine === "postgres") {
        if (typeChanged) statements.push(alter + " TYPE " + col.type + ";");
        if (nullChanged) statements.push(alter + (required ? " SET" : " DROP") + " NOT NULL;");
      } else if (engine === "mssql") {
        statements.push(alter + " " + col.type + (required ? " NOT NULL;" : " NULL;"));
      } else {
        statements.push(prefix + " MODIFY COLUMN " + columnSql(engine, { ...col, unique: false }, false) + ";");
      }
      changes.push({ label: label + ": " + old.dataType + " → " + col.type + (required ? " NOT NULL" : " NULL"),
        risk: "Review", sql: statements.join("\n") });
    }
    for (const c of extra) if (!used.has(c.name)) drops.push({ label: "Drop " + target + "." + q(c.name),
      risk: "Destructive", sql: "ALTER TABLE " + target + " DROP COLUMN " + q(c.name) + ";" });
  }
  const create = diagramToSql(model, engine, new Set(snapshot.keys()));
  return { changes: [...changes, ...drops], pending, create };
}

export function migrationSql(plan: ReturnType<typeof migration>, destructive = false) {
  const statements = plan.changes.filter(c => c.risk !== "Destructive").map(c => c.sql);
  const drops = destructive ? plan.changes.filter(c => c.risk === "Destructive").map(c => c.sql) : [];
  return [...statements, plan.create, ...drops].filter(s => s.trim()).join("\n\n");
}
