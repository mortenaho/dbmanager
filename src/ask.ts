import type { ColumnRef } from "./types";

const TABLE_LIMIT = 80;
const COLUMN_LIMIT = 24;
const TEXT_LIMIT = 20_000;

export function schemaText(columns: ColumnRef[]): { text: string; truncated: boolean } {
  let truncated = false;
  const tables = new Map<string, string[]>();
  for (const column of columns) {
    const schema = column.schema.trim();
    const key = schema ? `${schema}.${column.table}` : column.table;
    const list = tables.get(key) ?? [];
    if (list.length < COLUMN_LIMIT) list.push(`${column.name} ${column.dataType}`.trim());
    else truncated = true;
    tables.set(key, list);
  }
  const names = [...tables.keys()].sort((left, right) => left.localeCompare(right));
  const kept = names.slice(0, TABLE_LIMIT);
  let text = kept.map((name) => `${name}(${tables.get(name)?.join(", ") ?? ""})`).join("\n");
  truncated ||= names.length > kept.length;
  if (text.length > TEXT_LIMIT) {
    text = text.slice(0, TEXT_LIMIT);
    truncated = true;
  }
  if (truncated) text = `${text}\nSchema truncated.`;
  return { text, truncated };
}

export function sqlWithNote(sql: string, note: string): string {
  const line = note.replace(/[\r\n]+/g, " ").trim();
  const body = sql.trim();
  if (!line) return `${body}\n`;
  return `-- ${line}\n${body}\n`;
}

export const assistantTasks = {
  draft: ["Draft SQL", "Draft a SQL query for the request."],
  explain: ["Explain Query", "Return the original selected SQL unchanged. Explain its behavior, assumptions and relevant line numbers in NOTE."],
  fix: ["Fix SQL Error", "Correct only the selected SQL. Explain the cause, affected line and changes in NOTE."],
  optimize: ["Optimize Query", "Rewrite the selection preserving results. Explain tradeoffs, assumptions and how to measure performance. Never claim an unmeasured improvement."],
  index: ["Generate Index Suggestions", "Suggest index DDL for the selection. Explain assumptions, possible duplicate indexes, write and storage costs, and how to measure benefits."],
  procedure: ["Generate Stored Procedure", "Write a stored procedure with typed parameters in the selected dialect. Explain missing schema information."],
  data: ["Generate Test Data", "Generate synthetic INSERTs only, parents before children. Do not invent missing foreign keys; disclose unknown dependencies."],
  linq: ["SQL to LINQ", "Convert the selection to parameterized C# LINQ. Explain unsupported functions and dialect differences."],
  entity: ["C# Entity", "Generate an EF Core entity with correct composite key mapping. Flag unknown keys and precision; never infer missing keys."],
  dto: ["C# DTO", "Generate a transport DTO, not a persistence entity. Omit ORM mapping attributes."],
} as const;
export type AssistantTask = keyof typeof assistantTasks;
export const usesSelection = (task: AssistantTask) => ["explain", "fix", "optimize", "index", "linq"].includes(task);
export const isDotNet = (task: AssistantTask) => ["linq", "entity", "dto"].includes(task);

export function assistantPrompt(task: AssistantTask, question: string, selection: string, line: number, count: number, namespace: string, name: string) {
  if (usesSelection(task) && !selection.trim()) throw new Error("Select SQL in the active query first.");
  if (task === "draft" && !question.trim()) throw new Error("Type a question first.");
  const parts: string[] = [assistantTasks[task][1]];
  if (task === "data") {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Enter a positive row count.");
    parts.push("Rows per table: " + count);
  }
  if (isDotNet(task)) {
    if (!namespace.trim() || !name.trim()) throw new Error("Enter a namespace and type name.");
    parts.push("Return C# in the SQL: field, no markdown. Use nullable types and decimal where appropriate. Escape reserved identifiers with @. Namespace: " + namespace.trim() + "; type: " + name.trim());
  }
  if (question.trim()) parts.push(question.trim());
  if (usesSelection(task)) parts.push("Selected SQL starting at line " + line + ":\n" + selection);
  const text = parts.join("\n\n").trim();
  if ([...text].length > 4000) throw new Error("Request exceeds 4,000 characters. Shorten the selection or instructions.");
  return text;
}
