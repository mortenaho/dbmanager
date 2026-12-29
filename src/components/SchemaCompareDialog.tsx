import { useRef, useState } from "react";
import { executeSql, listColumns, listObjects } from "../api";
import { errorText, type Connection } from "../types";
import { relationCatalogSql } from "../sql/tableDesign";
import { compareSchema, type Entry, type Scope } from "../sql/schemaCompare";

type Endpoint = { id: string; label: string; connection: Connection; database: string };
type Props = {
  connections: Connection[];
  close: () => void;
  save: (report: string) => Promise<"saved" | "cancelled">;
};

export function SchemaCompareDialog({ connections, close, save }: Props) {
  const endpoints = connections.filter(c => !c.offline).flatMap(connection =>
    [...new Set([connection.database, ...connection.databases])].filter(Boolean).map(database => ({
      id: JSON.stringify([connection.id, database]), connection, database,
      label: connection.username + "@" + connection.host + ":" + connection.port + " / " + database,
    })));
  const [from, setFrom] = useState(endpoints[0]?.id ?? "");
  const [to, setTo] = useState(endpoints[1]?.id ?? "");
  const [scope, setScope] = useState<Scope>("All");
  const [hideKeys, setHideKeys] = useState(false);
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState("");
  const [report, setReport] = useState<[Entry[], Entry[]]>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const cancelled = useRef(false);
  const source = endpoints.find(e => e.id === from), target = endpoints.find(e => e.id === to);
  const invalid = !source || !target ? "Connect to two databases first." :
    source.connection.engine !== target.connection.engine ? "Choose databases using the same engine." :
    source.connection.host === target.connection.host && source.connection.port === target.connection.port &&
    source.database === target.database ? "Choose distinct databases." : "";
  function reset() { setReport(undefined); setNotice(""); setStatus(""); }
  function dismiss() { cancelled.current = true; close(); }

  async function read({ connection: c, database }: Endpoint) {
    const objects = (await listObjects(c.id, database)).filter(o =>
      (o.kind === "table" && scope !== "Views") || (o.kind === "view" && scope !== "Tables"));
    const entries: Entry[] = [];
    for (const object of objects) {
      if (cancelled.current) break;
      const { name, schema, kind } = object;
      setNotice(database + " · " + (entries.length + 1) + "/" + objects.length + " · " + name);
      try {
        const columns = await listColumns(c.id, database, schema, name);
        if (!columns.length) throw new Error("No visible columns");
        let foreignKeys: (string | null)[][] = [];
        if (kind === "table" && !cancelled.current) {
          const result = await executeSql(c.id, database, relationCatalogSql(c.engine, database, schema, name), 20000);
          const failure = result.messages.find(m => m.level === "error");
          const set = result.resultSets[0];
          if (failure || !set || set.truncated) throw new Error(failure?.text || "Incomplete foreign key metadata");
          foreignKeys = set.rows;
        }
        entries.push({ name, schema, kind, definition: { columns, foreignKeys } });
      } catch (reason) {
        entries.push({ name, schema, kind, definition: { error: errorText(reason) } });
      }
    }
    return entries;
  }
  async function compare() {
    if (!source || !target || invalid) return;
    reset(); setBusy(true);
    try {
      const a = await read(source);
      if (cancelled.current) return;
      const b = await read(target);
      compareSchema(source.connection.engine, a, b, false);
      setReport([a, b]); setNotice("");
    } catch (reason) { setNotice(errorText(reason)); }
    finally { setBusy(false); }
  }
  const rows = report && source && !invalid ? compareSchema(source.connection.engine, ...report, hideKeys) : [];
  const visible = rows.filter(r => (!status || r.status === status) && r.name.toLowerCase().includes(filter.toLowerCase()));
  function picker(label: string, value: string, change: (id: string) => void) {
    return <label>{label} <select style={{ maxWidth: "100%" }} value={value} onChange={e => { reset(); change(e.target.value); }}>
      {endpoints.map(e => <option key={e.id} value={e.id}>{e.label}</option>)}
    </select></label>;
  }
  async function download() {
    setBusy(true);
    try {
      const items = visible.map(row => !hideKeys ? row : { ...row, ...Object.fromEntries(
        [ "source", "target" ].map(side => {
          const d = side === "source" ? row.source : row.target;
          return [side, d && "columns" in d ? { columns: d.columns } : d];
        })) });
      const result = await save(JSON.stringify({ source: source?.label, target: target?.label, engine: source?.connection.engine,
        scope, hideKeys, filter, status, visibility: "Visible objects only. Absence does not prove deletion.", items }, null, 2));
      setNotice(result === "saved" ? "Report saved." : "Save cancelled.");
    } catch (reason) { setNotice(errorText(reason)); }
    finally { setBusy(false); }
  }
  return <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") dismiss(); }}>
    <section className="dialog script-dialog" role="dialog" aria-modal="true" aria-label="Schema Compare">
      <div className="dialog-title">Schema Compare · Source → Target</div>
      <fieldset disabled={busy} style={{ border: 0, display: "grid", gap: 8, padding: 12, minWidth: 0 }}>
        {picker("Source", from, setFrom)}
        {picker("Target", to, setTo)}
        <div className="script-toolbar">
          <button onClick={() => { reset(); setFrom(to); setTo(from); }}>Swap</button>
          <select aria-label="Object scope" value={scope} onChange={e => { reset(); setScope(e.target.value as Scope); }}>
            <option value="All">Tables and views</option><option>Tables</option><option>Views</option>
          </select>
          <button autoFocus className="default" disabled={!!invalid} onClick={() => void compare()}>Compare</button>
          <label><input type="checkbox" checked={hideKeys} onChange={e => setHideKeys(e.target.checked)} /> Ignore foreign keys in report</label>
        </div>
        <div>Visible columns, types, nullability, primary keys and table foreign keys. A missing object may be hidden by permissions. No changes are executed.</div>
        <div role="status">{invalid || notice}</div>
      </fieldset>
      {report && !invalid && <div className="script-toolbar">
        <input placeholder="Filter objects" aria-label="Filter objects" value={filter} onChange={e => setFilter(e.target.value)} />
        <select aria-label="Difference status" value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {["Source only", "Target only", "Different", "Equal", "Unknown"].map(s =>
            <option key={s} value={s}>{s} ({rows.filter(r => r.status === s).length})</option>)}
        </select>
        {visible.length} of {rows.length}
      </div>}
      <div className="dialog-body" style={{ flex: 1, overflow: "auto", userSelect: "text" }}>
        {visible.map(r => <details key={r.key} style={{ padding: 6, borderBottom: "1px solid var(--border)" }}>
          <summary style={{ cursor: "pointer" }}><strong>{r.status}</strong> · {r.kind} · {r.name}</summary>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            {[r.source, r.target].map((d, i) => <div key={i} style={{ minWidth: 0 }}>
              <h4>{i ? "Target" : "Source"}</h4>
              {!d ? "Not visible" : "error" in d ? d.error : <>
                {d.columns.map(c => <div key={c.name}>{c.name} · {c.dataType} {c.nullable ? "NULL" : "NOT NULL"} {c.primaryKey && "PK"}</div>)}
                {!hideKeys && d.foreignKeys.map((fk, j) => <div key={j}>FK · {fk.join(" · ")}</div>)}
              </>}
            </div>)}
          </div>
        </details>)}
      </div>
      <div className="dialog-actions">
        <button disabled={busy || !report || !!invalid} onClick={() => void download()}>Save JSON report</button>
        <button onClick={dismiss}>Close</button>
      </div>
    </section>
  </div>;
}
