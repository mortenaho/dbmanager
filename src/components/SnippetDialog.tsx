import { useState } from "react";
import { engineLabel, errorText, type EngineKind } from "../types";
import { saveTemplate, snippetKey, type Template } from "../sql/templates";

export function SnippetDialog({ items, engine, update, close, insert }: {
  items: Template[]; engine?: EngineKind; update: (items: Template[]) => void; close: () => void; insert: (sql: string) => void;
}) {
  const blank: Template = { engine: engine ?? "postgres", label: "", detail: "", documentation: "", insertText: "" };
  const [index, select] = useState(-1);
  const [draft, setDraft] = useState(blank);
  const [message, notify] = useState("");
  function pick(i: number) { select(i); setDraft(items[i] ?? blank); notify(""); }
  function persist(remove: boolean) {
    try {
      if (remove && !window.confirm("Delete saved snippet " + items[index].label + "?")) return;
      const next = remove ? items.filter((_,i) => i !== index) : saveTemplate(items, index, draft);
      localStorage.setItem(snippetKey, JSON.stringify(next));
      update(next);
      if (remove) pick(-1);
      else {
        const i = index < 0 ? items.length : index;
        select(i); setDraft(next[i]); notify("Saved locally.");
      }
    } catch (reason) { notify(errorText(reason)); }
  }
  return <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") close(); }}>
    <section className="dialog" role="dialog" aria-modal="true" aria-label="SQL Snippets">
      <div className="dialog-title">SQL Snippets</div>
      <div className="dialog-body" style={{ display: "grid", gap: 10 }}>
        <select autoFocus aria-label="Saved snippets" value={index} onChange={e => pick(Number(e.target.value))}>
          <option value={-1}>New snippet</option>
          {items.map((s,i) => <option key={i} value={i}>{s.label} · {engineLabel(s.engine)} · {s.detail}</option>)}
        </select>
        <select aria-label="Engine" value={draft.engine} onChange={e => setDraft({ ...draft, engine: e.target.value as EngineKind })}>
          {(["postgres","mssql","mysql"] as const).map(v => <option key={v} value={v}>{engineLabel(v)}</option>)}
        </select>
        <input aria-label="Shortcut" placeholder="Shortcut" value={draft.label} onChange={e => setDraft({ ...draft, label: e.target.value })} />
        <input aria-label="Description" placeholder="Description" value={draft.detail} onChange={e => setDraft({ ...draft, detail: e.target.value })} />
        <textarea aria-label="Snippet SQL" spellCheck={false} style={{ height: "28vh", fontFamily: "var(--mono)" }} value={draft.insertText}
          onChange={e => setDraft({ ...draft, insertText: e.target.value })} />
        <small>Use {"${1:table}"} and {"${2:condition}"} for Tab stops, $0 for the final cursor. Stored locally as plain text.</small>
        {draft.engine !== engine && <span>Open a matching query to insert this snippet.</span>}
        <span role="status">{message}</span>
      </div>
      <div className="dialog-actions">
        <button disabled={index < 0} onClick={() => persist(true)}>Delete</button>
        <button className="default" onClick={() => persist(false)}>Save</button>
        <button disabled={engine !== draft.engine || !draft.insertText.trim()} onClick={() => { close(); insert(draft.insertText); }}>Insert</button>
        <button onClick={close}>Close</button>
      </div>
    </section>
  </div>;
}
