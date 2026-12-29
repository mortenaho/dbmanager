import { useState } from "react";
import { listColumns, listObjects } from "../api";
import { clrType, generateClass, propertyName, type Property } from "../sql/csharp";
import { errorText, type Connection, type DbObject } from "../types";

export function CodeGeneratorDialog({ connections, close, save }: {
  connections: Connection[]; close: () => void; save: (name: string, text: string) => Promise<string>;
}) {
  const targets = connections.filter(c => !c.offline).flatMap(c => [...new Set([c.database,...c.databases])].filter(Boolean)
    .map(db => ({ c, db, id: JSON.stringify([c.id,db]) })));
  const [id, choose] = useState("");
  const target = targets.find(t => t.id === id);
  const [tables, setTables] = useState<DbObject[]>([]);
  const [index, select] = useState(-1);
  const table = tables[index];
  const [columns, setColumns] = useState<Property[]>([]);
  const [entity, setEntity] = useState(true);
  const [nullable, setNullable] = useState(true);
  const [name, setName] = useState("");
  const [ns, setNs] = useState("App.Models");
  const [busy, setBusy] = useState(false);
  const [message, notify] = useState("");
  let code = "", invalid = "";
  try {
    if (target && table && columns.length) code = generateClass(table.schema, table.name, name, ns, entity, nullable, columns);
  } catch (reason) { invalid = errorText(reason); }
  async function work(action: () => Promise<void>) {
    setBusy(true); notify("");
    try { await action(); } catch (reason) { notify(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function load(value: string) {
    choose(value); setTables([]); select(-1); setColumns([]);
    const item = targets.find(t => t.id === value);
    if (!item) return;
    const visible = (await listObjects(item.c.id, item.db)).filter(t => t.kind === "table");
    setTables(visible);
    if (!visible.length) notify("No visible tables.");
  }
  async function pick(i: number) {
    select(i); setColumns([]);
    if (!target || !tables[i]) return;
    const t = tables[i];
    setName(propertyName(t.name));
    const data = await listColumns(target.c.id, target.db, t.schema, t.name);
    if (!data.length) throw new Error("No visible columns.");
    setColumns(data.map(c => ({ ...c, property: propertyName(c.name), clr: clrType(target.c.engine, c.dataType) })));
  }
  function change(i: number, patch: Partial<Property>) {
    setColumns(columns.map((c,j) => i === j ? { ...c, ...patch } : c));
  }
  return <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape" && !busy) close(); }}>
    <section className="dialog script-dialog" role="dialog" aria-modal="true" aria-label="C# Code Generator">
      <div className="dialog-title">C# Code Generator · Local metadata only</div>
      <fieldset disabled={busy} style={{ border: 0, flex: 1, overflow: "auto", minWidth: 0 }} onChange={() => notify("")}>
        <div className="script-toolbar">
          <select aria-label="Database" autoFocus value={id} onChange={e => void work(() => load(e.target.value))}>
            <option value="">Choose database</option>
            {targets.map(t => <option key={t.id} value={t.id}>{t.c.name} · {t.c.host}:{t.c.port} / {t.db}</option>)}
          </select>
          <select aria-label="Table" value={index} onChange={e => void work(() => pick(Number(e.target.value)))}>
            <option value={-1}>Choose table</option>
            {tables.map((t,i) => <option key={i} value={i}>{[t.schema,t.name].filter(Boolean).join(".")}</option>)}
          </select>
        </div>
        <div className="script-toolbar">
          <select aria-label="Output type" value={entity ? "entity" : "dto"} onChange={e => setEntity(e.target.value === "entity")}>
            <option value="entity">Entity</option><option value="dto">DTO</option>
          </select>
          <label>Class <input value={name} onChange={e => setName(e.target.value)} /></label>
          <label>Namespace <input value={ns} onChange={e => setNs(e.target.value)} /></label>
          <label><input type="checkbox" checked={nullable} onChange={e => setNullable(e.target.checked)} /> Nullable references</label>
        </div>
        {entity && columns.filter(c => c.primaryKey).length > 1 && <p>Composite key: DataAnnotations in column order. For EF Core configure HasKey in the model builder instead of multiple Key attributes.</p>}
        {entity && columns.length > 0 && !columns.some(c => c.primaryKey) && <p>No primary key reported. No key inferred.</p>}
        <details open={!!invalid}><summary>Property mappings ({columns.length})</summary>
          {columns.map((c,i) => <div key={c.name}>
            <label>{c.name} · {c.dataType} → <input value={c.property} onChange={e => change(i,{property:e.target.value})} /></label>
            <select aria-label={"Type for " + c.name} value={c.clr} onChange={e => change(i,{clr:e.target.value})}>
              <option value="">Choose type</option>
              {["string","bool","byte","sbyte","short","ushort","int","uint","long","ulong","decimal","float","double","Guid","DateOnly","DateTime","DateTimeOffset","TimeSpan","byte[]","object"].map(t => <option key={t}>{t}</option>)}
            </select>
          </div>)}
        </details>
        {code && <textarea aria-label="C# preview" readOnly value={code} style={{ width:"100%", height:"40vh", fontFamily:"var(--mono)" }} />}
      </fieldset>
      <div className="dialog-actions">
        <span role="status">{invalid || message || (busy ? "Working…" : "")}</span>
        <button disabled={!code || busy} onClick={() => void work(async () => { await navigator.clipboard.writeText(code); notify("Copied."); })}>Copy</button>
        <button disabled={!code || busy} onClick={() => void work(async () => notify(await save(name + ".cs", code)))}>Save .cs</button>
        <button disabled={busy} onClick={close}>Close</button>
      </div>
    </section>
  </div>;
}
