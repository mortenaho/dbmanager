import type { EngineKind } from "../types";
import { sqlSnippets, type SqlSnippet } from "./complete";

export type Template = SqlSnippet & { engine: EngineKind };
export const snippetKey = "dbmanager.userSnippets.v1";

export function readTemplates(): Template[] {
  try {
    const data = JSON.parse(localStorage.getItem(snippetKey) ?? "[]");
    return data.filter((s: Template) => s && ["postgres", "mssql", "mysql"].includes(s.engine) &&
      [s.label, s.detail, s.insertText, s.documentation].every(v => typeof v === "string"));
  } catch { return []; }
}

export function saveTemplate(items: Template[], index: number, draft: Template) {
  const label = draft.label.trim();
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(label)) throw new Error("Use a shortcut starting with a letter or underscore.");
  if (!draft.insertText.trim() || !draft.detail.trim()) throw new Error("Enter a description and SQL.");
  const match = (s: SqlSnippet) => s.label.toLowerCase() === label.toLowerCase();
  if (sqlSnippets(draft.engine).some(match) || items.some((s,i) => i !== index && s.engine === draft.engine && match(s)))
    throw new Error("Shortcut already used for this engine.");
  const next = [...items];
  next[index < 0 ? items.length : index] = { ...draft, label, documentation: draft.detail };
  return next;
}
