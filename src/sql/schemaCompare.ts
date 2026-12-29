import type { ColumnInfo, DbObject, EngineKind } from "../types";

export type Definition = { columns: ColumnInfo[]; foreignKeys: (string | null)[][] } | { error: string };
export type Entry = Pick<DbObject, "schema" | "name" | "kind"> & { definition: Definition };
export type Scope = "Tables" | "Views" | "All";
export function compareSchema(engine: EngineKind, left: Entry[], right: Entry[], hideKeys: boolean) {
  function index(entries: Entry[]) {
    const map = new Map<string, Entry>();
    for (const entry of entries) {
      const key = JSON.stringify([engine === "mysql" ? "" : entry.schema, entry.kind, entry.name]);
      if (map.has(key)) throw new Error("Ambiguous object: " + entry.name);
      map.set(key, entry);
    }
    return map;
  }
  function signature(entry: Entry) {
    const d = entry.definition;
    if ("error" in d) return null;
    const columns = d.columns.map(c => [c.name, c.dataType, c.nullable, c.primaryKey]);
    const keys = hideKeys ? [] : d.foreignKeys.map(row => {
      const values = [...row];
      if (engine === "mysql" && values[2] === entry.schema) values[2] = "<current database>";
      return JSON.stringify(values);
    }).sort();
    return JSON.stringify([columns, keys]);
  }
  const source = index(left), target = index(right);
  return [...new Set([...source.keys(), ...target.keys()])].sort().map(key => {
    const a = source.get(key), b = target.get(key);
    const object = a ?? b!;
    const l = a && signature(a), r = b && signature(b);
    const status = l === null || r === null ? "Unknown" : !a ? "Target only" : !b ? "Source only" :
      l === r ? "Equal" : "Different";
    return { key, kind: object.kind, name: [object.schema, object.name].filter(Boolean).join("."), status,
      source: a?.definition, target: b?.definition };
  });
}
