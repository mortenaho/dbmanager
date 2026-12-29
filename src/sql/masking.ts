import type { ResultSet } from "../types";

export function maskResults(sets: ResultSet[], names: string[] | null): ResultSet[] {
  if (names === null) return [];
  if (!names.length) return sets;
  const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
  const blocked = new Set(names.map(normalize));
  return sets.map(set => {
    const flags = set.columns.map(name => blocked.has(normalize(name)));
    if (!flags.some(Boolean) && set.rows.every(r => r.length === flags.length)) return set;
    return { ...set, rows: set.rows.map(row => flags.map((hide,i) =>
      hide || row.length !== flags.length ? "••••" : row[i])) };
  });
}
