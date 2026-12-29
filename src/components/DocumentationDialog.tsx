import { useRef, useState } from "react";
import { executeSql, listColumns, listObjects } from "../api";
import { engineLabel, errorText, type Connection, type DbObject } from "../types";
import { columnCommentSql, indexCatalogSql, relationCatalogSql, parseIndexes, parseRelations } from "../sql/tableDesign";
import { renderDocumentation, signatureSql, type DocItem, type DocSection } from "../sql/documentation";

async function documentObject(c: Connection, db: string, object: DbObject, comments: boolean, stopped: () => boolean): Promise<DocItem> {
  const { schema, name, kind } = object;
  const sections: DocSection[] = [];
  const args = [c.engine, db, schema, name] as const;
  async function read(sql: string) {
    if (stopped()) throw new Error("Cancelled");
    if (c.engine !== "mssql" && [db, schema, name].some(s => s.includes("\\"))) throw new Error("Unsupported catalog name");
    const result = await executeSql(c.id, db, sql, 20000);
    const set = result.resultSets[0];
    if (!set || set.truncated || result.messages.some(m => m.level === "error")) throw new Error("Incomplete metadata");
    return set.rows;
  }
  async function section(title: string, headings: string[], load: () => Promise<DocSection["rows"]>) {
    if (stopped()) return;
    try { sections.push({ title, headings, rows: await load() }); }
    catch { sections.push({ title, headings, rows: null }); }
  }
  if (kind === "table" || kind === "view") {
    await section("Columns", ["Name", "Type", "Nullable", "Key"], async () => {
      const cols = await listColumns(c.id, db, schema, name);
      return cols.length ? cols.map(col => [col.name, col.dataType, col.nullable ? "Yes" : "No", col.primaryKey ? "PK" : null]) : null;
    });
    if (comments) await section("Column descriptions", ["Column", "Description"], () => read(columnCommentSql(...args)));
    if (kind === "table") {
      await section("Indexes", ["Name", "Type", "Unique", "Columns"], async () =>
        parseIndexes(await read(indexCatalogSql(...args))).map(i => [i.name, i.kind, i.unique ? "Yes" : "No", i.columns.join(", ")]));
      await section("Foreign keys", ["Name", "Columns", "References", "Delete", "Update"], async () =>
        parseRelations(c.engine, await read(relationCatalogSql(...args))).map(r => [
          r.name, r.columns.join(", "), [r.refSchema, r.refTable].filter(Boolean).join(".") + " (" + r.refColumns.join(", ") + ")", r.onDelete, r.onUpdate,
        ]));
    }
  } else {
    await section("Signature", c.engine === "postgres" ? ["OID", "Arguments", "Returns"] :
      ["Routine", "Mode", "Parameter", "Type", "Returns"], async () => {
        const rows = await read(signatureSql(c.engine, db, object));
        return rows.length ? rows : null;
      });
  }
  return { object, sections };
}

export function DocumentationDialog({ connections, close, save }: {
  connections: Connection[]; close: () => void; save: (html: string) => Promise<string>;
}) {
  const targets = connections.filter(c => !c.offline).flatMap(c => [...new Set([c.database, ...c.databases])].filter(Boolean)
    .map(db => ({ c, db, id: JSON.stringify([c.id, db]) })));
  const [id, choose] = useState("");
  const target = targets.find(t => t.id === id);
  const [objects, setObjects] = useState<DbObject[]>([]);
  const [selected, select] = useState(new Set<number>());
  const [filter, setFilter] = useState("");
  const [comments, include] = useState(false);
  const [preview, show] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, notify] = useState("");
  const cancelled = useRef(false);
  const visible = objects.map((o,i) => ({ o, i })).filter(({ o }) =>
    [o.schema, o.name, o.kind].join(".").toLowerCase().includes(filter.trim().toLowerCase()));
  function dismiss() { cancelled.current = true; close(); }
  async function work(action: () => Promise<void>) {
    setBusy(true); notify("");
    try { await action(); } catch (reason) { notify(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function load(value: string) {
    choose(value); setObjects([]); select(new Set()); setFilter(""); include(false);
    const item = targets.find(t => t.id === value);
    if (!item) return;
    const entries = (await listObjects(item.c.id, item.db)).filter(o => ["table","view","function","procedure"].includes(o.kind));
    setObjects(entries);
    if (!entries.length) notify("No visible objects.");
  }
  async function generate() {
    if (!target) return;
    const items: DocItem[] = [];
    for (const i of [...selected].sort((a,b) => a-b)) {
      if (cancelled.current) return;
      notify("Reading metadata " + (items.length+1) + "/" + selected.size);
      items.push(await documentObject(target.c, target.db, objects[i], comments, () => cancelled.current));
    }
    if (cancelled.current) return;
    show(renderDocumentation(engineLabel(target.c.engine), target.db, items, new Date().toISOString()));
    const missing = items.flatMap(item => item.sections).filter(s => !s.rows).length;
    notify(missing ? missing + " unavailable sections. Review before saving." : "Review the document before sharing.");
  }
  return <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") dismiss(); }}>
    <section className="dialog script-dialog" role="dialog" aria-modal="true" aria-label="Database Documentation">
      <div className="dialog-title">Database Documentation · {selected.size} selected</div>
      {preview ? <iframe title="Documentation preview" sandbox="" srcDoc={preview}
        style={{ flex: 1, minHeight: 180, background: "white", border: 0 }} /> : <>
        <div className="script-toolbar">
          <select aria-label="Documentation source" disabled={busy} autoFocus value={id} onChange={e => void work(() => load(e.target.value))}>
            <option value="">Select database</option>
            {targets.map(t => <option key={t.id} value={t.id}>{t.c.name} · {t.c.host}:{t.c.port} / {t.db}</option>)}
          </select>
          <input placeholder="Filter schema, name or type" disabled={busy} value={filter} onChange={e => setFilter(e.target.value)} />
          <button disabled={busy} onClick={() => select(new Set([...selected, ...visible.map(v => v.i)]))}>Select visible</button>
          <button disabled={busy} onClick={() => select(new Set())}>Clear all</button>
        </div>
        <div className="dialog-body" style={{ flex: 1, overflow: "auto" }}>
          <label><input disabled={busy} type="checkbox" checked={comments} onChange={e => include(e.target.checked)} /> Include column descriptions (review for sensitive content)</label>
          <p>Metadata only. No table rows, routine bodies or connection credentials.</p>
          {visible.map(({o,i}) => <label key={i} style={{ display: "block", padding: 4 }}>
            <input disabled={busy} type="checkbox" checked={selected.has(i)} onChange={e => {
              const next = new Set(selected);
              if (e.target.checked) next.add(i); else next.delete(i);
              select(next);
            }} /> {[o.schema,o.name].filter(Boolean).join(".")} · {o.kind}
          </label>)}
        </div>
      </>}
      <div className="dialog-actions">
        <span role="status">{message}</span>
        {preview ? <>
          <button disabled={busy} onClick={() => { show(""); notify(""); }}>Back</button>
          <button disabled={busy} onClick={() => void work(async () => notify(await save(preview) === "saved" ? "Document saved." : "Save cancelled."))}>Save HTML</button>
        </> : <button disabled={busy || !target || !selected.size} onClick={() => void work(generate)}>Preview</button>}
        <button onClick={dismiss}>{busy ? "Cancel" : "Close"}</button>
      </div>
    </section>
  </div>;
}
