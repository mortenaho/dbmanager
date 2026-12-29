import { quoteIdent, type EngineKind } from "../types";

export type Row = (string | null)[];
export type Diff = { key: string; source?: Row; target?: Row; status: "Insert" | "Update" | "Delete" | "Equal" };
export type Mapping = { source: string; target: string; key: boolean };

export function compareRows(source: Row[], target: Row[], mapping: Mapping[]): Diff[] {
  const keys = mapping.flatMap((m, i) => m.key ? [i] : []);
  if (!keys.length) throw new Error("Select at least one key column.");
  if (new Set(mapping.map(m => m.target)).size !== mapping.length) throw new Error("Duplicate target mapping.");
  function index(rows: Row[]) {
    const result = new Map<string, Row>();
    for (const row of rows) {
      if (row.length !== mapping.length || keys.some(i => row[i] == null)) throw new Error("Missing or NULL key.");
      const key = JSON.stringify(keys.map(i => row[i]));
      if (result.has(key)) throw new Error("Duplicate comparison key: " + key);
      result.set(key, row);
    }
    return result;
  }
  const a = index(source), b = index(target);
  return [...new Set([...a.keys(), ...b.keys()])].sort().map(key => {
    const source = a.get(key), target = b.get(key);
    return { key, source, target, status: !source ? "Delete" : !target ? "Insert" :
      source.every((v, i) => v === target[i]) ? "Equal" : "Update" };
  });
}

export function syncPlan(engine: EngineKind, table: string, mapping: Mapping[], selected: Diff[]) {
  const names = mapping.map(m => quoteIdent(engine, m.target));
  function literal(value: string | null) {
    if (value === null) return "NULL";
    if (value.includes("\0")) throw new Error("Embedded NUL cannot be scripted.");
    if (engine === "mysql") return "CONVERT(X'" + Array.from(new TextEncoder().encode(value), b => b.toString(16).padStart(2, "0")).join("") + "' USING utf8mb4)";
    const escaped = value.replace(/'/g, "''");
    return engine === "mssql" ? "N'" + escaped + "'" : "E'" + escaped.split("\\").join("\\\\") + "'";
  }
  const changes = selected.filter(d => d.status !== "Equal").sort((a,b) =>
    ["Insert","Update","Delete"].indexOf(a.status) - ["Insert","Update","Delete"].indexOf(b.status));
  return changes.map(d => {
    if (!d.target && d.source) return "INSERT INTO " + table + " (" + names.join(", ") + ") VALUES (" + d.source.map(literal).join(", ") + ");";
    const where = " WHERE " + mapping.flatMap((m,i) => m.key ? [names[i] + " = " + literal(d.target![i])] : []).join(" AND ");
    if (!mapping.some(m => m.key)) throw new Error("Key required");
    if (!d.source) return "DELETE FROM " + table + where + ";";
    const set = mapping.flatMap((m,i) => !m.key && d.source![i] !== d.target![i] ? [names[i] + " = " + literal(d.source![i])] : []);
    return "UPDATE " + table + " SET " + set.join(", ") + where + ";";
  });
}

export function verifyRows(before: Diff[], after: Diff[], selected: Set<string>) {
  const expected = before.flatMap(d => {
    const row = selected.has(d.key) ? d.source : d.target;
    return row ? [row] : [];
  });
  const actual = after.flatMap(d => d.target ? [d.target] : []);
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error("Target differs from the selected changes.");
}
