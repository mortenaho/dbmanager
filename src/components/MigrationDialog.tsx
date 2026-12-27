import { useRef, useState } from "react";
import { listColumns, listObjects } from "../api";
import { errorText, type Connection, type EngineKind } from "../types";
import { migration, migrationSql, type Snapshot } from "../sql/migration";
import type { DbmlModel } from "../sql/dbml";

export function MigrationDialog({ model, engine, connections, save, close }: {
  model: DbmlModel;
  engine: EngineKind;
  connections: Connection[];
  save: (name: string, sql: string) => Promise<"saved" | "cancelled">;
  close: () => void;
}) {
  const targets = connections.filter(c => !c.offline && c.engine === engine).flatMap(c =>
    [...new Set([c.database, ...c.databases])].filter(Boolean).map(database => ({
      id: JSON.stringify([c.id, database]), connection: c, database,
    })));
  const [id, setId] = useState(targets[0]?.id ?? "");
  const target = targets.find(t => t.id === id);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [destructive, setDestructive] = useState(false);
  const [sql, setSql] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const stopped = useRef(false);
  function reset() {
    setSnapshot(undefined); setMapping({}); setSql(""); setMessage(""); setDestructive(false);
  }
  function cancel() { stopped.current = true; close(); }
  async function compare() {
    if (!target) return;
    reset();
    setBusy(true);
    try {
      const { connection, database } = target;
      const objects = await listObjects(connection.id, database);
      const data: Snapshot = new Map();
      for (const table of model.tables) {
        if (stopped.current) return;
        const schema = table.schema || (engine === "postgres" ? "public" : "dbo");
        const matches = objects.filter(o => o.name === table.name && (engine === "mysql" || schema === o.schema));
        if (!matches.length) continue;
        const obj = matches.find(o => o.kind === "table");
        if (!obj) throw new Error(table.name + " exists but is not a table.");
        const columns = await listColumns(connection.id, database, obj.schema, obj.name);
        if (!columns.length) throw new Error("Cannot read columns for " + table.name);
        data.set(table, columns);
      }
      setSnapshot(data);
    } catch (reason) { setMessage(errorText(reason)); }
    finally { setBusy(false); }
  }
  let plan: ReturnType<typeof migration> | undefined;
  let invalid = "";
  try { if (snapshot && target) plan = migration(model, engine, snapshot, mapping); }
  catch (reason) { invalid = errorText(reason); }
  function generate() {
    if (!plan) return;
    const text = migrationSql(plan, destructive);
    setSql(text);
    setMessage(text ? "" : "No automatic changes selected.");
  }
  async function download() {
    setBusy(true);
    try { setMessage(await save("Migration.sql", sql) === "saved" ? "Migration saved." : "Save cancelled."); }
    catch (reason) { setMessage(errorText(reason)); }
    finally { setBusy(false); }
  }
  return <div className="overlay front" onKeyDown={e => {
    e.stopPropagation();
    if (e.key === "Escape") cancel();
  }}>
    <section className="dialog script-dialog" role="dialog" aria-modal="true" aria-label="Compare with Database">
      <div className="dialog-title">Diagram → Database · {engine}</div>
      <div className="dialog-body" style={{ overflow: "auto", flex: 1 }}>
        <select autoFocus aria-label="Target database" disabled={busy} value={id} onChange={e => { reset(); setId(e.target.value); }}>
          {targets.map(t => <option key={t.id} value={t.id}>{t.connection.name} · {t.connection.host}:{t.connection.port} / {t.database}</option>)}
        </select>
        <button disabled={busy || !target} onClick={() => void compare()}>Compare</button>
        {!target && <p>Connect to a matching database first.</p>}
        <p>Preview only. Compares diagram tables, column types, nullability and primary keys. Unlisted tables are preserved. Review existing foreign keys, defaults, indexes and identity settings manually.</p>
        {engine === "mysql" && <p>MODIFY can remove attributes not specified in the diagram. RENAME COLUMN requires MySQL 8+.</p>}
        {plan?.pending.map(p => <div key={p.id}><label>{p.label} <select value={mapping[p.id] ?? ""} onChange={e => {
          setMapping({ ...mapping, [p.id]: e.target.value }); setSql(""); setDestructive(false); setMessage("");
        }}>
          <option value="">Resolve possible rename…</option><option value="add">Add new column</option>
          {p.candidates.map(c => <option key={c} value={"rename:" + c} disabled={Object.entries(mapping).some(([label, choice]) =>
            label !== p.id && label.slice(0, label.lastIndexOf(".")) === p.id.slice(0, p.id.lastIndexOf(".")) && choice === "rename:" + c)}>Rename {c}</option>)}
        </select></label></div>)}
        {plan && !plan.changes.length && !plan.pending.length && <p>No differences in compared fields.</p>}
        {plan?.changes.map(c => <div key={c.label}><strong>{c.risk}</strong> · {c.label}</div>)}
        {plan?.changes.some(c => c.risk === "Destructive") && <label><input type="checkbox" checked={destructive}
          onChange={e => { setDestructive(e.target.checked); setSql(""); }} /> Include DROP COLUMN statements (data loss)</label>}
        {sql && <textarea readOnly aria-label="Migration SQL" value={sql} style={{ width: "100%", height: "28vh", fontFamily: "var(--mono)" }} />}
        <div role="status">{invalid || message || (busy ? "Working…" : "")}</div>
      </div>
      <div className="dialog-actions">
        <button disabled={busy || !plan || plan.pending.some(p => !mapping[p.id])} onClick={generate}>Generate Migration</button>
        <button disabled={busy || !sql || !target} onClick={() => void download()}>Save SQL</button>
        <button onClick={cancel}>Close</button>
      </div>
    </section>
  </div>;
}
