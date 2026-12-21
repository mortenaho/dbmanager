import { quoteIdent, type Connection, type DbObject, type EngineKind } from "../types";

export type Location = { connection: Connection; database: string; object: DbObject; column?: string };
export type Pin = { profile: string; database: string; schema: string; name: string; kind: string };
export const pinKey = "dbm.explorer.pins";

export function profileKey(c: Connection) {
  return c.profileId || JSON.stringify([c.engine, c.host, c.port, c.username, c.name]);
}

export function readPins(): Pin[] {
  try {
    const data = JSON.parse(localStorage.getItem(pinKey) || "[]");
    return Array.isArray(data) ? data.filter(p => p && ["profile","database","schema","name","kind"].every(k => typeof p[k] === "string")) : [];
  } catch { return []; }
}

export function sameObject(a: DbObject, b: DbObject) {
  return a.kind === b.kind && a.schema === b.schema && a.name === b.name;
}

export function qualified({connection, database, object, column}: Location, engine = connection.engine) {
  const parts = [connection.engine === "mysql" ? database : object.schema, object.name];
  if (column) parts.push(column);
  return parts.map(part => quoteIdent(engine, part)).join(".");
}

export function parseSearch(value: string) {
  const [prefix, ...rest] = value.trim().toLowerCase().split(":");
  const kind = rest.length ? (prefix === "sp" ? "procedure" : prefix) : "all";
  const term = rest.length ? rest.join(":").trim() : prefix;
  if (!term || !["all","table","view","procedure","function","column","schema"].includes(kind)) return null;
  return { kind, term };
}

export function searchTargets(connections: Connection[], current: {connectionId: string; database: string} | null, scope: string) {
  const active = connections.find(c => c.id === current?.connectionId) ?? connections[0];
  return connections.flatMap(connection => {
    if (scope !== "all" && connection !== active) return [];
    const database = (connection.id === current?.connectionId && current.database) || connection.database || connection.databases[0];
    return (scope === "database" ? database ? [database] : [] : connection.databases)
      .map(database => ({ connection, database }));
  });
}

// Catalog edges only. Filter by identity locally; no user identifiers enter SQL.
export function dependencySql(engine: EngineKind) {
  if (engine === "mssql") return `SELECT DISTINCT SCHEMA_NAME(a.schema_id), a.name, a.type, SCHEMA_NAME(b.schema_id), b.name, b.type
    FROM sys.sql_expression_dependencies d JOIN sys.objects a ON a.object_id=d.referencing_id
    JOIN sys.objects b ON b.object_id=d.referenced_id WHERE a.is_ms_shipped=0
    UNION SELECT SCHEMA_NAME(a.schema_id), a.name, a.type, SCHEMA_NAME(b.schema_id), b.name, b.type
    FROM sys.foreign_keys f JOIN sys.objects a ON a.object_id=f.parent_object_id JOIN sys.objects b ON b.object_id=f.referenced_object_id`;
  if (engine === "mysql") return `SELECT VIEW_SCHEMA, VIEW_NAME, 'view', TABLE_SCHEMA, TABLE_NAME, 'relation'
    FROM information_schema.VIEW_TABLE_USAGE WHERE VIEW_SCHEMA=DATABASE() AND TABLE_SCHEMA=DATABASE()
    UNION SELECT TABLE_SCHEMA, TABLE_NAME, 'table', REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, 'table'
    FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_SCHEMA=DATABASE()`;
  return `SELECT DISTINCT n.nspname, a.relname, 'view', m.nspname, b.relname, 'relation'
    FROM pg_rewrite r JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=r.oid AND d.refclassid='pg_class'::regclass
    JOIN pg_class a ON a.oid=r.ev_class JOIN pg_namespace n ON n.oid=a.relnamespace
    JOIN pg_class b ON b.oid=d.refobjid JOIN pg_namespace m ON m.oid=b.relnamespace
    WHERE a.oid<>b.oid AND a.relkind IN ('v','m') AND n.nspname NOT IN ('pg_catalog','information_schema')
    UNION SELECT n.nspname,a.proname,CASE WHEN a.prokind='p' THEN 'procedure' ELSE 'function' END,m.nspname,b.relname,'relation'
    FROM pg_depend d JOIN pg_proc a ON a.oid=d.objid JOIN pg_namespace n ON n.oid=a.pronamespace
    JOIN pg_class b ON b.oid=d.refobjid JOIN pg_namespace m ON m.oid=b.relnamespace
    WHERE d.classid='pg_proc'::regclass AND d.refclassid='pg_class'::regclass
    UNION SELECT n.nspname,a.relname,'table',m.nspname,b.relname,'table'
    FROM pg_constraint f JOIN pg_class a ON a.oid=f.conrelid JOIN pg_namespace n ON n.oid=a.relnamespace
    JOIN pg_class b ON b.oid=f.confrelid JOIN pg_namespace m ON m.oid=b.relnamespace WHERE f.contype='f'`;
}

export function neighbors(rows: (string | null)[][], objects: DbObject[], root: DbObject, sources: boolean) {
  const matches = (obj: DbObject, row: (string | null)[], i: number) => {
    const type = row[i+2]?.trim();
    const kind = type === "U" ? "table" : type === "V" ? "view" : type === "P" ? "procedure"
      : ["FN","IF","TF","FS","FT"].includes(type || "") ? "function" : type;
    return obj.schema === row[i] && obj.name === row[i+1] &&
      (kind === "relation" ? ["table","view"].includes(obj.kind) : obj.kind === kind);
  };
  const edges = rows.filter(row => matches(root, row, sources ? 0 : 3));
  return objects.filter(obj => !sameObject(obj, root) && edges.some(row => matches(obj, row, sources ? 3 : 0)));
}
