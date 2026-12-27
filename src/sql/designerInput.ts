import type { EngineKind } from "../types";
import { decimalType, engineTypes, parseColumnType, sizedType, type ColumnDraft } from "./tableDesign";

type Field = Pick<ColumnDraft, "name" | "dataType" | "length" | "precision" | "scale">;

export function columnErrors(engine: EngineKind, rows: Field[], existing: string[] = []) {
  const counts = new Map<string, number>();
  for (const name of [...existing, ...rows.map(row => row.name)]) {
    const key = name.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return rows.map(row => {
    const key = row.name.trim().toLowerCase();
    if (!key) return "Name required. Use Delete to remove a column.";
    if (counts.get(key)! > 1) return "Duplicate column name.";
    if (sizedType(row.dataType)) {
      const max = engine === "mssql" ? (row.dataType.startsWith("n") ? 4000 : 8000)
        : engine === "mysql" ? (row.dataType === "char" ? 255 : 65535) : 10485760;
      const unbounded = (engine === "mssql" && /^(n?varchar|varbinary)$/i.test(row.dataType)) ||
        (engine === "postgres" && row.dataType === "varchar");
      if (!Number.isInteger(row.length) || row.length < 0 || row.length > max || (!row.length && !unbounded))
        return "Length must be 1–" + max + (unbounded ? " or unbounded." : ".");
    }
    if (decimalType(row.dataType)) {
      const max = engine === "mssql" ? 38 : engine === "mysql" ? 65 : 1000;
      if (!Number.isInteger(row.precision) || row.precision < 1 || row.precision > max) return "Precision must be 1–" + max + ".";
      if (!Number.isInteger(row.scale) || row.scale < 0 || row.scale > row.precision || (engine === "mysql" && row.scale > 30))
        return "Scale exceeds precision or engine limit.";
    }
    return "";
  });
}

export function parsePastedColumns(engine: EngineKind, text: string, existing: string[]) {
  const lines = text.replace(/\r/g, "").replace(/\n+$/, "").split("\n");
  const rows = lines.map(line => {
    const cells = line.split("\t").map(cell => cell.trim());
    const [name, type = "", nullable = "yes"] = cells;
    const parsed = parseColumnType(type);
    const validType = engineTypes(engine).includes(parsed.dataType) &&
      (/^[a-z0-9 ]+$/i.test(type) ||
        (sizedType(parsed.dataType) && /^[a-z ]+\((?:[1-9]\d*|max)\)$/i.test(type) &&
          (!/max/i.test(type) || engine === "mssql")) ||
        (decimalType(parsed.dataType) && /^[a-z]+\(\d+,\s*\d+\)$/i.test(type)));
    const error = cells.length > 3 ? "Expected Name, Type, Nullable." : !validType ? "Invalid data type."
      : !/^(yes|no|true|false|1|0|null|not null)$/i.test(nullable) ? "Invalid Nullable value." : "";
    if (sizedType(parsed.dataType) && !type.includes("(")) parsed.length = 50;
    return { ...parsed, name, nullable: /^(yes|true|1|null)$/i.test(nullable), error };
  });
  const errors = columnErrors(engine, rows, existing);
  return rows.map((row, i) => ({ ...row, error: row.error || errors[i] }));
}

export function compatibleTypes(left: string, right: string) {
  const normalize = (type: string) => {
    const base = parseColumnType(type).dataType;
    return ({ int: "integer", int2: "smallint", bool: "boolean", decimal: "numeric",
      "timestamp without time zone": "timestamp" } as Record<string, string>)[base] ?? base;
  };
  return normalize(left) === normalize(right);
}
