import type { ColumnInfo, EngineKind } from "../types";

export function propertyName(value: string) {
  const name = value.split(/[^\p{L}\p{Nd}]+/u).filter(Boolean).map(s => s[0].toUpperCase() + s.slice(1)).join("");
  return /^\p{L}/u.test(name) ? name : "_" + name;
}

export function clrType(engine: EngineKind, raw: string) {
  const type = raw.toLowerCase().replace(/\([^)]*\)/g, "").trim();
  if (type === "timestamp" && engine === "mssql") return "byte[]";
  if (type === "tinyint" && engine === "mysql") return "sbyte";
  if (type === "float" && engine === "mysql") return "float";
  const types: Record<string,string> = {
    int: "int", integer: "int", int4: "int", mediumint: "int", smallint: "short", int2: "short", tinyint: "byte",
    bigint: "long", int8: "long", "bigint unsigned": "ulong", "int unsigned": "uint", "tinyint unsigned": "byte",
    "smallint unsigned": "ushort", numeric: "decimal", decimal: "decimal", money: "decimal", smallmoney: "decimal",
    real: "float", float4: "float", float8: "double", float: "double", double: "double", "double precision": "double",
    boolean: "bool", bool: "bool", bit: "bool", uuid: "Guid", uniqueidentifier: "Guid",
    date: "DateOnly", time: "TimeSpan", "time without time zone": "TimeSpan", datetime: "DateTime", smalldatetime: "DateTime",
    datetime2: "DateTime", timestamp: "DateTime", "timestamp without time zone": "DateTime",
    datetimeoffset: "DateTimeOffset", "timestamp with time zone": "DateTimeOffset", timestamptz: "DateTimeOffset",
    binary: "byte[]", varbinary: "byte[]", image: "byte[]", blob: "byte[]", bytea: "byte[]", rowversion: "byte[]",
    text: "string", ntext: "string", varchar: "string", nvarchar: "string", char: "string", nchar: "string",
    "character varying": "string", character: "string", json: "string", jsonb: "string", xml: "string", longtext: "string",
  };
  return Object.prototype.hasOwnProperty.call(types, type) ? types[type] : "";
}

export type Property = ColumnInfo & { property: string; clr: string };

export function generateClass(schema: string, table: string, name: string, namespace: string, entity: boolean, nullable: boolean, columns: Property[]) {
  const valid = (s: string) => /^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(s);
  if (!valid(name) || !namespace.split(".").every(valid)) throw new Error("Enter a valid class name and namespace.");
  const used = new Set([name]);
  const literal = (s: string) => JSON.stringify(s).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const lines = ["#nullable " + (nullable ? "enable" : "disable"), "using System;"];
  if (entity) lines.push("using System.ComponentModel.DataAnnotations;", "using System.ComponentModel.DataAnnotations.Schema;");
  lines.push("", "namespace " + namespace.split(".").map(s => "@" + s).join(".") + ";", "");
  if (entity) lines.push("[Table(" + literal(table) + (schema ? ", Schema = " + literal(schema) : "") + ")]");
  lines.push("public sealed class @" + name, "{");
  let key = 0;
  for (const c of columns) {
    if (!valid(c.property) || used.has(c.property)) throw new Error("Invalid or conflicting property: " + c.property);
    used.add(c.property);
    if (!c.clr) throw new Error("Choose a C# type for " + c.name + " (" + c.dataType + ").");
    const reference = ["string","byte[]","object"].includes(c.clr);
    if (entity) {
      if (c.primaryKey) lines.push("    [Key]");
      lines.push("    [Column(" + literal(c.name) + ", TypeName = " + literal(c.dataType) + (c.primaryKey ? ", Order = " + key++ : "") + ")]");
      const length = /\((\d+)\)/.exec(c.dataType);
      if (length && reference && Number(length[1]) > 0) lines.push("    [MaxLength(" + length[1] + ")]");
      if (reference && !c.nullable) lines.push("    [Required]");
    }
    const optional = c.nullable && (!reference || nullable);
    lines.push("    public " + c.clr + (optional ? "?" : "") + " @" + c.property + " { get; set; }" +
      (reference && nullable && !optional ? " = default!;" : ""), "");
  }
  return lines.join("\n") + "}\n";
}
