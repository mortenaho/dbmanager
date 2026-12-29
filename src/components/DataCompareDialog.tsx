import { useState } from "react";
import { executeSql, listColumns, listObjects } from "../api";
import { invoke } from "../loading";
import { errorText, quoteIdent, type ColumnInfo, type Connection, type DbObject } from "../types";
import { compareRows, syncPlan, verifyRows, type Diff, type Mapping } from "../sql/dataCompare";

type Side = { connection: Connection; database: string; label: string };
type Table = DbObject & { columns: ColumnInfo[] };
type Props = { connections: Connection[]; close: () => void; save: (name: string, text: string) => Promise<string> };
const limit = 20000;
const pageSize = 50;

function qualified(side: Side, table: DbObject) {
  const engine = side.connection.engine;
  return [engine === "mysql" ? side.database : table.schema, table.name].filter(Boolean).map(n => quoteIdent(engine, n)).join(".");
}

async function read(side: Side, table: Table, names: string[], tx?: string) {
  const { engine, id } = side.connection;
  const fields = names.map(name => quoteIdent(engine, name)).join(", ");
  const sql = "SELECT " + fields + " FROM " + qualified(side, table) +
    (tx ? engine === "mssql" ? " WITH (UPDLOCK, HOLDLOCK)" : " FOR UPDATE" : "");
  const result = await executeSql(id, side.database, sql, limit, false, tx);
  const set = result.resultSets[0];
  const error = result.messages.find(m => m.level === "error");
  if (error || !set || set.truncated || set.rows.length >= limit) throw new Error(error?.text || "Incomplete results. Compare fewer than 20,000 rows per table.");
  return set.rows;
}

export function DataCompareDialog({ connections, close, save }: Props) {
  const sides = connections.filter(c => !c.offline).flatMap(connection =>
    [...new Set([connection.database, ...connection.databases])].filter(Boolean).map(database => ({
      connection, database, label: connection.username + "@" + connection.host + ":" + connection.port + " / " + database,
    })));
  const [ids, setIds] = useState([0, 1]);
  const [a,b] = ids.map(i => sides[i]);
  const [lists, setLists] = useState<DbObject[][]>([[], []]);
  const [tables, setTables] = useState<(Table | undefined)[]>([]);
  const [mapping, setMapping] = useState<Mapping[]>([]);
  const [rows, setRows] = useState<Diff[]>();
  const [selected, select] = useState(new Set<string>());
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(0);
  const [preview, setPreview] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [source, target] = tables;
  const fields = mapping.filter(m => m.target);
  const invalid = !a || !b ? "Connect to two databases first." : a.connection.engine !== b.connection.engine ?
    "Choose the same engine." : a.connection.host === b.connection.host && a.connection.port === b.connection.port && a.database === b.database ?
    "Choose distinct databases." : "";
  const visible = (rows ?? []).filter(r => (!status || r.status === status) &&
    (!filter || [...r.source ?? [], ...r.target ?? []].some(v => v?.includes(filter))));
  const slice = visible.slice(page * pageSize, (page + 1) * pageSize);
  const chosen = rows?.filter(r => selected.has(r.key)) ?? [];
  const primary = target?.columns.filter(c => c.primaryKey) ?? [];
  const keys = fields.filter(f => f.key);
  const blocked = b?.connection.readOnly ? "Read-only destination." :
    !primary.length || primary.length !== keys.length || !primary.every(c => keys.some(k => k.target === c.name)) ?
      "Apply requires the complete destination primary key." :
    fields.some(m => [source?.columns.find(c => c.name === m.source), target?.columns.find(c => c.name === m.target)]
      .some(c => !c || /binary|bytea|blob|image|rowversion/i.test(c.dataType))) ? "Binary synchronization is unsupported." : "";

  function reset() { setRows(undefined); select(new Set()); setPreview([]); setPage(0); setMessage(""); }
  function changeSides(next: number[]) { reset(); setIds(next); setLists([[], []]); setTables([]); setMapping([]); }
  async function work(action: () => Promise<void>) {
    setBusy(true); setMessage("");
    try { await action(); } catch (reason) { setMessage(errorText(reason)); }
    finally { setBusy(false); }
  }
  async function load() {
    changeSides(ids);
    const result = [];
    for (const side of [a,b]) result.push((await listObjects(side.connection.id, side.database)).filter(t => t.kind === "table"));
    setLists(result);
    if (result.some(list => !list.length)) setMessage("No visible tables on one side.");
  }
  async function pick(i: number, index: number) {
    reset(); setMapping([]);
    const next = [...tables], side = i ? b : a, table = lists[i][index];
    next[i] = undefined; setTables([...next]);
    if (!table) return;
    const columns = await listColumns(side.connection.id, side.database, table.schema, table.name);
    if (!columns.length) throw new Error("Cannot read table columns.");
    next[i] = { ...table, columns }; setTables(next);
    if (next[0] && next[1]) setMapping(next[0].columns.map(c => ({
      source: c.name, target: next[1]!.columns.some(t => t.name === c.name) ? c.name : "", key: c.primaryKey,
    })));
  }
  async function snapshot(tx?: string) {
    const left = await read(a, source!, fields.map(m => m.source));
    const right = await read(b, target!, fields.map(m => m.target), tx);
    return compareRows(left, right, fields);
  }
  async function compare() { reset(); setRows(await snapshot()); }
  function mark(items: Diff[], checked: boolean) {
    const next = new Set(selected);
    for (const d of items) if (d.status !== "Equal") checked ? next.add(d.key) : next.delete(d.key);
    select(next); setPreview([]); setMessage("");
  }
  async function validate(tx?: string) {
    const fresh = await snapshot(tx);
    if (JSON.stringify(fresh) !== JSON.stringify(rows)) throw new Error("Data changed. Compare again.");
    return syncPlan(b.connection.engine, qualified(b, target!), fields, chosen);
  }
  async function dryRun() {
    setPreview([]);
    const sql = await validate();
    setPreview(sql); setMessage("Read-only dry run: snapshots match. Review SQL and recovery before applying.");
  }
  async function apply() {
    if (!preview.length || blocked || invalid || !window.confirm("Apply " + preview.length + " changes to " + b.label + " / " +
      target!.name + "? Deletes: " + chosen.filter(d => d.status === "Delete").length + ". Confirm you have a backup.")) return;
    let tx = "", committing = false;
    try {
      if (b.connection.engine === "mysql") {
        const name = target!.name;
        const result = await executeSql(b.connection.id, b.database, "SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()", limit);
        const set = result.resultSets[0];
        if (!set || set.truncated || !set.rows.some(row => row[0] === name && row[1] === "InnoDB")) throw new Error("InnoDB required for rollback.");
      }
      tx = await invoke<string>("begin_manual", { connectionId: b.connection.id, database: b.database });
      const sql = await validate(tx);
      if (JSON.stringify(sql) !== JSON.stringify(preview)) throw new Error("Preview changed.");
      for (const statement of sql) {
        const result = await executeSql(b.connection.id, b.database, statement, limit, false, tx);
        const failure = result.messages.find(m => m.level === "error");
        if (failure) throw new Error(failure.text);
      }
      const check = await read(b, target!, fields.map(m => m.target), tx);
      verifyRows(rows!, compareRows([], check, fields), selected);
      committing = true;
      await invoke("finish_manual", { id: tx, commit: true });
      tx = "";
      const fresh = await snapshot();
      verifyRows(rows!, fresh, selected);
      reset(); setRows(fresh); setMessage("Committed and verified. Comparison refreshed.");
    } catch (reason) {
      let outcome = committing ? tx ? "Commit outcome unknown. Verify before retrying." : "Committed; verification failed." : "Not applied.";
      if (tx && !committing) {
        try { await invoke("finish_manual", { id: tx, commit: false }); outcome = "Rolled back."; }
        catch { outcome = "Outcome unknown. Verify before retrying."; }
      }
      reset(); setMessage(outcome + " " + errorText(reason));
    }
  }
  return <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (!busy && e.key === "Escape") close(); }}>
    <section className="dialog script-dialog" role="dialog" aria-modal="true" aria-label="Data Compare">
      <div className="dialog-title">Data Compare · Source → Target</div>
      <fieldset disabled={busy} style={{ border: 0, minWidth: 0, overflow: "auto", flex: 1, userSelect: "text" }}>
        {["Source", "Target"].map((label,i) => <div key={label} className="script-toolbar">
          <label>{label} <select value={ids[i]} onChange={e => changeSides(ids.map((v,j) => i === j ? Number(e.target.value) : v))}>
            {sides.map((side,j) => <option key={j} value={j}>{side.label}</option>)}
          </select></label>
          <select aria-label={label + " table"} value={lists[i].findIndex(t => t.name === tables[i]?.name && t.schema === tables[i]?.schema)}
            onChange={e => { const n = Number(e.target.value); void work(() => pick(i, n)); }}>
            <option value={-1}>Select table</option>
            {lists[i].map((t,j) => <option key={j} value={j}>{[t.schema,t.name].filter(Boolean).join(".")}</option>)}
          </select>
        </div>)}
        <button onClick={() => changeSides([ids[1],ids[0]])}>Swap</button>
        <button autoFocus disabled={!!invalid} onClick={() => void work(load)}>Load tables</button> {invalid}
        {source && target && <>
          <p>Exact, case-sensitive returned text. No rounding or time-zone conversion. NULL is distinct from 0 and empty text.</p>
          <details open={!rows}><summary>Column mapping · {fields.length} included</summary>
            {mapping.map((m,i) => <div key={m.source}>
              <label><input type="checkbox" checked={m.key} disabled={!m.target} onChange={e => {
                reset(); setMapping(mapping.map((x,j) => j === i ? { ...m, key: e.target.checked } : x));
              }} /> Key · {m.source} → </label>
              <select aria-label={"Map " + m.source} value={m.target} onChange={e => {
                reset(); setMapping(mapping.map((x,j) => j === i ? { ...m, target: e.target.value, key: !!e.target.value && m.key } : x));
              }}><option value="">Exclude</option>{target.columns.map(c => <option key={c.name}>{c.name}</option>)}</select>
            </div>)}
          </details>
          <button disabled={!keys.length} onClick={() => void work(compare)}>Compare data</button>
          {!keys.length && " Select a comparison key."}
        </>}
        {rows && <>
          <div className="script-toolbar">
            <input placeholder="Filter returned values" value={filter} onChange={e => { setFilter(e.target.value); setPage(0); }} />
            <select aria-label="Row status" value={status} onChange={e => { setStatus(e.target.value); setPage(0); }}>
              <option value="">All ({rows.length})</option>
              {["Insert","Delete","Update","Equal"].map(s => <option value={s} key={s}>{s} ({rows.filter(d => d.status === s).length})</option>)}
            </select>
            <button disabled={!page} onClick={() => setPage(page-1)}>Previous</button>
            {page+1} / {Math.max(1,Math.ceil(visible.length/pageSize))}
            <button disabled={(page+1)*pageSize >= visible.length} onClick={() => setPage(page+1)}>Next</button>
            <button onClick={() => mark(slice,true)}>Select page</button><button onClick={() => mark(chosen,false)}>Clear all</button>
          </div>
          <p>Insert = source only · Delete = target only · Update = different. Filters do not clear selections.</p>
          <div style={{ maxHeight: "30vh", overflow: "auto" }}>
            {slice.map(d => <details key={d.key}><summary>
              <input aria-label={"Select " + d.key} type="checkbox" disabled={d.status === "Equal"} checked={selected.has(d.key)}
                onChange={e => mark([d],e.target.checked)} /> {d.status} · {d.key}
            </summary>
              {fields.map((m,i) => <div key={m.source} style={{ fontWeight: d.source?.[i] !== d.target?.[i] ? 700 : 400, overflowWrap: "anywhere" }}>
                {m.source} → {m.target}: {d.source ? JSON.stringify(d.source[i]) : "—"} → {d.target ? JSON.stringify(d.target[i]) : "—"}
              </div>)}
            </details>)}
          </div>
          <h4>Synchronization · {chosen.length} selected</h4>
          <div>One table: inserts → updates → deletes. Foreign keys remain enforced. Excluded columns use defaults on insert.</div>
          <details><summary>Deletes ({chosen.filter(d => d.status === "Delete").length})</summary>
            {chosen.filter(d => d.status === "Delete").map(d => <div key={d.key}>{d.key}</div>)}
          </details>
          <details><summary>Recovery plan</summary>
            <p>Back up the target before Apply. Errors before commit roll back the transaction. Restore deleted rows and excluded columns from your backup; verify triggers and cascades separately.</p>
            <button disabled={!chosen.length} onClick={() => void work(async () => setMessage(await save("BeforeSync.json",
              JSON.stringify({ database: b.label, table: target?.name, fields, chosen }, null, 2))))}>Save mapped before-images</button>
          </details>
          <button disabled={!chosen.length} onClick={() => void work(dryRun)}>Dry Run</button> {blocked}
          {!!preview.length && <>
            <p>{a.label} → {b.label} · {preview.length} statements</p>
            <textarea readOnly aria-label="Synchronization SQL" style={{ width: "100%", height: 140, fontFamily: "var(--mono)" }} value={preview.join("\n")} />
            <button onClick={() => void work(async () => setMessage(await save("Sync.sql", preview.join("\n"))))}>Save SQL</button>
            <button disabled={!!blocked || !!invalid} onClick={() => void work(apply)}>Apply selected</button>
          </>}
        </>}
      </fieldset>
      <div className="dialog-actions"><span role="status" style={{ overflowWrap: "anywhere" }}>{busy ? "Working…" : message}</span>
        <button disabled={busy} onClick={close}>Close</button></div>
    </section>
  </div>;
}
