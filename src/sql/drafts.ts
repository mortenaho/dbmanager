import type { Connection, QueryTab } from "../types";

type Draft = Pick<QueryTab, "title" | "sql" | "database" | "line" | "column"> & { target: string };

export function collectDrafts(tabs: QueryTab[], connections: Connection[]): Draft[] {
  return tabs.filter(t => t.sql !== t.savedSql).map(t => {
    const connection = connections.find(c => c.id === t.connectionId);
    const target = connection ? connection.name + " / " + connection.host + ":" + connection.port : t.previousTarget || "";
    return { title: t.title, sql: t.sql, database: t.database, line: t.line, column: t.column, target };
  });
}

export function parseDrafts(raw: string): Draft[] {
  const rows = JSON.parse(raw);
  if (!Array.isArray(rows) || !rows.every(d => d &&
    [d.title, d.sql, d.database, d.target].every(v => typeof v === "string") &&
    [d.line, d.column].every(v => Number.isSafeInteger(v) && v > 0))) {
    throw new Error("Invalid SQL recovery data.");
  }
  return rows;
}
