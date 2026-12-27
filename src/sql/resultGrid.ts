import { quoteIdent, type EngineKind, type ResultSet } from "../types";
import { uniqueKeys } from "../export";

type Value = string | null;
export type Picked = { rows: number[]; cols: number[]; sparse?: Map<number, Set<number>> };
export type CopyFormat = "Headers" | "Plain" | "CSV" | "JSON" | "Markdown" | "INSERT" | "C# Object";
export type Mapping = {engine: EngineKind; schema: string; table: string; names: string[]; types: string[]; nullable?: boolean[]};

function decimal(value: Value) {
  if (!value || value.length > 512) return null;
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value.trim());
  if (!m || (!m[2] && !m[3]) || Math.abs(Number(m[4] || 0)) > 308) return null;
  const scale = (m[3]?.length ?? 0) - Number(m[4] || 0);
  return { n: BigInt((m[1] === "-" ? "-" : "") + m[2] + (m[3] ?? "")) * 10n ** BigInt(Math.max(0, -scale)), scale: Math.max(0, scale) };
}

function display(n: bigint, scale: number) {
  const digits = (n < 0n ? -n : n).toString().padStart(scale + 1, "0");
  return (n < 0n ? "-" : "") + (scale ? (digits.slice(0, -scale) + "." + digits.slice(-scale)).replace(/\.?0+$/, "") : digits);
}

export function selectionStats(set: ResultSet, pick: Picked) {
  let count = 0, numbers = 0, sum = 0n, scale = 0;
  for (const r of pick.rows) for (const c of pick.sparse?.get(r) ?? pick.cols) {
    count++;
    const d = decimal(set.rows[r]?.[c]);
    if (!d) continue;
    numbers++;
    if (scale < d.scale) { sum *= 10n ** BigInt(d.scale - scale); scale = d.scale; }
    sum += d.n * 10n ** BigInt(scale - d.scale);
  }
  if (!numbers) return { count, numbers, sum: "—", average: "—" };
  const divisor = BigInt(numbers);
  const scaled = sum * 100000000n;
  const rounded = (scaled + (scaled < 0n ? -1n : 1n) * (divisor / 2n)) / divisor;
  const average = (scaled % divisor ? "≈" : "") + display(rounded, scale + 8);
  return { count, numbers, sum: display(sum, scale), average };
}

export function localRows(set: ResultSet, filters: Record<number, string>, sort: {col:number; dir:number} | null) {
  const active = Object.entries(filters).filter(([,v]) => v).map(([k,v]) => [Number(k),v.toLowerCase()] as const);
  const rows = set.rows.filter(row => active.every(([i,v]) => (row[i] ?? "NULL").toLowerCase().includes(v)));
  if (!sort) return rows;
  const { col, dir } = sort;
  const values = rows.map(r => r[col]).filter((v): v is string => v !== null && v !== "");
  const numeric = values.every(v => decimal(v));
  const dates = !numeric && values.every(v => /^\d{4}-\d\d-\d\d/.test(v) && Number.isFinite(Date.parse(v)));
  const collator = new Intl.Collator(undefined, { numeric: true });
  const parsed = new Map(values.map(v => [v, numeric ? decimal(v) : null]));
  return rows.sort((a,b) => {
    const x = a[col], y = b[col];
    if (x === y) return 0;
    if (x === null || y === null) return x === null ? 1 : -1;
    if (x === "" || y === "") return x === "" ? 1 : -1;
    const p = parsed.get(x), q = parsed.get(y);
    if (p && q) {
      const delta = p.n * 10n ** BigInt(q.scale) - q.n * 10n ** BigInt(p.scale);
      return dir * (delta < 0n ? -1 : delta > 0n ? 1 : 0);
    }
    return dir * (dates ? Date.parse(x) - Date.parse(y) : collator.compare(x,y));
  });
}

export function inferType(values: Value[]) {
  const nonNull = values.filter((v): v is string => v !== null);
  if (nonNull.length && nonNull.every(v => /^(true|false)$/i.test(v))) return "bool";
  if (nonNull.length && nonNull.every(v => /^\d{4}-\d\d-\d\d(?:[T ]|$)/.test(v) && Number.isFinite(Date.parse(v)))) return "DateTime";
  if (nonNull.length && nonNull.every(v => /^-?(0|[1-9]\d{0,17})$/.test(v))) return "long";
  if (nonNull.length && nonNull.every(v => /^-?(0|[1-9]\d*)(\.\d+)?$/.test(v) && v.length <= 28)) return "decimal";
  return "string";
}

export function copyText(set: ResultSet, pick: Picked, format: CopyFormat, map?: Mapping) {
  const keys = uniqueKeys(pick.cols.map(c => set.columns[c]));
  const data = pick.rows.map(r => pick.cols.map(c => pick.sparse && !pick.sparse.get(r)?.has(c) ? undefined : set.rows[r][c]));
  if (format === "JSON") return JSON.stringify(data.map(row => Object.fromEntries(keys.map((k,i) => [k,row[i]]))), null, 2);
  if (format === "Markdown") {
    const line = (values: (Value | undefined)[]) => "| " + values.map(v => v === null ? "NULL" : (v ?? "")
      .replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/\\/g,"\\\\").replace(/\|/g,"\\|").replace(/\r?\n/g,"<br>")).join(" | ") + " |";
    return [line(keys),line(keys.map(() => "---")),...data.map(line)].join("\n");
  }
  if (format === "INSERT" || format === "C# Object") {
    if (!map) throw new Error("Review the destination and column mapping first.");
    const sql = format === "INSERT";
    const names = map.names.map(s => s.trim());
    if (names.some(s => !s || /[\0\r\n]/.test(s)) || new Set(names).size !== names.length) throw new Error("Choose unique, nonempty column names.");
    if (sql && !map.table.trim()) throw new Error("Enter a destination table.");
    if (!sql && names.some(s => !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(s))) throw new Error("Use valid C# property names.");
    const quote = (s: string) => quoteIdent(map.engine, s);
    const target = [map.schema.trim(),map.table.trim()].filter(Boolean).map(quote).join(".");
    const nullable = keys.map((_,i) => map.nullable?.[i] || data.some(row => row[i] === null));
    const lines = data.map(row => {
      const indices = row.flatMap((v,i) => v === undefined ? [] : [i]);
      const values = indices.map(i => {
        const v = row[i]!;
        const type = map.types[i];
        if (sql) {
          if (v === null) return "NULL";
          const value = map.engine === "mysql" ? v.replace(/\\/g,"\\\\") : v;
          return (map.engine === "mssql" ? "N" : "") + "'" + value.replace(/'/g,"''") + "'";
        }
        const cast = "(" + type + (nullable[i] ? "?" : "") + ")";
        let literal = "null";
        if (v !== null) {
          if (type === "string") literal = JSON.stringify(v).replace(/[\u0085\u2028\u2029]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4,"0"));
          else if (type === "bool" && /^(true|false|0|1)$/i.test(v)) literal = /^(true|1)$/i.test(v) ? "true" : "false";
          else if (type === "long" && inferType([v]) === "long") literal = v + "L";
          else if (type === "decimal" && ["long","decimal"].includes(inferType([v]))) literal = v + "m";
          else if (type === "DateTime" && Number.isFinite(Date.parse(v))) literal = "System.DateTime.Parse(" + JSON.stringify(v) + ", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.RoundtripKind)";
          else throw new Error("Incompatible type for " + names[i]);
        }
        return "@" + names[i] + " = " + cast + literal;
      });
      return sql ? "INSERT INTO " + target + " (" + indices.map(i => quote(names[i])).join(", ") + ") VALUES (" + values.join(", ") + ");"
        : "    new { " + values.join(", ") + " }";
    });
    return sql ? lines.join("\n") : "new object[] {\n" + lines.join(",\n") + "\n}";
  }
  const separator = format === "CSV" ? "," : "\t";
  const line = (row: (Value | undefined)[]) => row.map(v => {
    if (v == null) return "";
    return v === "" || v.includes(separator) || /[\r\n"]/.test(v) ? '"' + v.replace(/"/g,'""') + '"' : v;
  }).join(separator);
  return [...(format === "Plain" ? [] : [line(keys)]),...data.map(line)].join("\r\n");
}
