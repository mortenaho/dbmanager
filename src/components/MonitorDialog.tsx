import { useEffect, useState } from "react";
import { listHistory } from "../api";
import { invoke } from "../loading";
import { errorText, type Connection, type QueryResponse } from "../types";
import { cacheMetrics, historyMetrics, sessions, waitChain, type Metric, type SessionSample } from "../sql/monitor";

type Mode = "performance" | "sessions";
type Props = { mode: Mode; connections: Connection[]; initial?: Connection | null; database: string; close: () => void };

export function MonitorDialog({ mode, connections, initial, database, close }: Props) {
  const targets = connections.filter(c => !c.offline).flatMap(c =>
    [...new Set([c.database, ...c.databases, ...(initial?.id === c.id ? [database] : [])])].filter(Boolean).map(db =>
      ({ c, db, key: JSON.stringify([c.id, db]) })));
  const [key, choose] = useState(JSON.stringify([initial?.id, database || initial?.database]));
  const target = targets.find(t => t.key === key);
  return <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") close(); }}>
    <section className="dialog script-dialog" role="dialog" aria-modal="true" aria-labelledby="monitor-title">
      <div className="dialog-title" id="monitor-title">{mode === "performance" ? "Query Performance Monitor" : "Session Manager"}</div>
      <div className="script-toolbar">
        <select aria-label="Monitor target" autoFocus value={target?.key ?? ""} onChange={e => choose(e.target.value)}>
          <option value="">Select connection and database</option>
          {targets.map(({ c, db, key }) => <option key={key} value={key}>{c.name} · {c.username}@{c.host}:{c.port} / {db}</option>)}
        </select>
        <span className="spacer" /><button onClick={close}>Close</button>
      </div>
      {target ? <Samples key={key} mode={mode} connection={target.c} database={target.db} /> :
        <p>Choose an online connection to start monitoring.</p>}
    </section>
  </div>;
}

function Samples({ mode, connection: c, database }: { mode: Mode; connection: Connection; database: string }) {
  const perf = mode === "performance";
  const [cache, setCache] = useState(false);
  const [show, setShow] = useState(false);
  const [minutes, setMinutes] = useState(60);
  const [threshold, setThreshold] = useState(0);
  const [sort, setSort] = useState<"elapsed" | "count" | "cpu" | "reads" | "time">("elapsed");
  const [seconds, setSeconds] = useState(10);
  const [paused, pause] = useState(false);
  const [refresh, reload] = useState(0);
  const [user, setUser] = useState("");
  const [db, setDb] = useState("");
  const [active, select] = useState("");
  const [metrics, setMetrics] = useState<Metric[]>([]);
  const [live, setLive] = useState<SessionSample[]>([]);
  const [updated, setUpdated] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const server = c.host + ":" + c.port;

  useEffect(() => {
    if (paused) return;
    let disposed = false;
    let timer: number;
    async function sample() {
      setLoading(true);
      try {
        const now = Date.now(), since = now - minutes * 60000;
        let values: Metric[] = [], items: SessionSample[] = [];
        if (perf && !cache) {
          const history = await listHistory("", { database, connection: server, from: new Date(since).toISOString() });
          values = historyMetrics(history.filter(h => h.server === server && h.account === c.username &&
            h.engine === c.engine && h.databaseName === database), since, show);
        } else {
          const result = await invoke<QueryResponse>("monitor_snapshot", {
            connectionId: c.id, database, performance: perf, showText: show,
          });
          const failure = result.messages.find(m => m.level === "error");
          const set = result.resultSets[0];
          if (failure || !set || set.truncated) throw new Error(failure?.text || "Incomplete sample. Check monitoring permissions.");
          if (perf) values = cacheMetrics(set.rows, now, since);
          else items = sessions(set.rows);
        }
        if (disposed) return;
        setLive(items); setMetrics(values); setUpdated(Date.now()); setError("");
        select(old => (perf ? values.some(v => v.id === old) : items.some(v => v.identity === old)) ? old : "");
      } catch (reason) {
        if (!disposed) { setError(errorText(reason)); setLive([]); setMetrics([]); select(""); }
      } finally {
        if (!disposed) { setLoading(false); timer = window.setTimeout(sample, seconds * 1000); }
      }
    }
    void sample();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [c.id, c.engine, c.username, server, database, perf, cache, show, seconds, minutes, refresh, paused]);

  const rows = metrics.filter(m => m.elapsed >= threshold).sort((a,b) => (b[sort] ?? -1) - (a[sort] ?? -1));
  const filtered = live.filter(s => s.user.toLowerCase().includes(user.toLowerCase()) && s.database.toLowerCase().includes(db.toLowerCase()));
  const selected = live.find(s => active && s.identity === active);
  const detail = rows.find(m => m.id === active);
  const source = perf ? cache ? "SQL Server plan cache · latest 500 statements · last execution, lifetime plan counts" :
    "Local history · latest 500 records · counts by exact SQL in window" :
    ({ postgres: "pg_stat_activity / pg_locks (PostgreSQL 14+)", mssql: "sys.dm_exec_sessions / requests", mysql: "performance_schema / InnoDB (MySQL 8+)" })[c.engine];
  function clear() { setMetrics([]); select(""); setUpdated(0); }
  return <>
    <div className="script-toolbar">
      <label>Sample every <select value={seconds} onChange={e => setSeconds(Number(e.target.value))}>
        {[5,10,30,60].map(n => <option key={n} value={n}>{n} s</option>)}</select></label>
      <button onClick={() => { pause(!paused); setLoading(false); }}>{paused ? "Resume" : "Pause"}</button>
      <button disabled={paused || loading} onClick={() => reload(n => n+1)}>Refresh</button>
      <span role="status">{paused ? "Paused" : loading ? "Sampling…" : "Monitoring"} · Last success: {updated ? new Date(updated).toLocaleTimeString() : "—"}</span>
    </div>
    <div className="dialog-body" style={{ overflow: "auto", flex: 1, userSelect: "text" }}>
      <p>{source} · — = unavailable. {perf ? "" : "Server-wide, visible sessions only. Wait times in ms."}</p>
      {perf ? <div className="script-toolbar">
        {c.engine === "mssql" && <select aria-label="Metrics source" disabled={paused} value={cache ? "cache" : "local"} onChange={e => { clear(); setCache(e.target.value === "cache"); setShow(false); setSort("elapsed"); }}>
          <option value="local">Local history</option><option value="cache">Server cache</option></select>}
        <select aria-label="Time window" disabled={paused} value={minutes} onChange={e => { clear(); setMinutes(Number(e.target.value)); }}>
          {[5,15,60,1440].map(n => <option key={n} value={n}>Last {n} min</option>)}</select>
        <label>Min ms <input type="number" min={0} style={{ width: 76 }} value={threshold} onChange={e => setThreshold(Math.max(0,Number(e.target.value)))} /></label>
        <select aria-label="Sort descending" value={sort} onChange={e => setSort(e.target.value as typeof sort)}>
          <option value="elapsed">Duration ↓</option><option value="count">Executions ↓</option>
          <option value="cpu" disabled={!cache}>CPU ↓</option><option value="reads" disabled={!cache}>Reads ↓</option><option value="time">Latest ↓</option>
        </select>
        <label><input type="checkbox" checked={show} disabled={paused && !show} onChange={e => { setShow(e.target.checked); if (!e.target.checked) setMetrics(old => old.map(m => ({ ...m, text: "" }))); }} /> Reveal SQL</label>
      </div> : <div className="script-toolbar">
        <input placeholder="Filter user" value={user} onChange={e => setUser(e.target.value)} />
        <input placeholder="Filter database" value={db} onChange={e => setDb(e.target.value)} />
      </div>}
      {error && <p className="dialog-error" role="alert">{error}</p>}
      {detail && <details open><summary>{detail.status} · {new Date(detail.time).toLocaleString()} · {detail.elapsed} ms</summary>
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 140, overflow: "auto" }}>{show ? detail.text || "Unavailable" : "SQL hidden"}</pre></details>}
      {selected && <div>Wait chain: {waitChain(live, selected).map(s =>
        <button key={s.id} disabled={!s.identity} onClick={() => { select(s.identity); setDb(""); setUser(""); }}>
          #{s.id} → {s.blockers.join(", ") || "No visible blocker"}</button>)}</div>}
      <table className="monitor-grid"><thead><tr>{(perf ?
        ["Execution", "Last seen", "Duration ms", "Executions", "CPU ms", "Logical reads"] :
        ["Session", "User", "Database", "State", "Wait ms", "Blockers", "Wait event"]).map(h => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{perf ? rows.map(m => <tr key={m.id} aria-selected={active === m.id}>
          <td><button title={m.id} onClick={() => select(m.id)}>{cache ? m.id.slice(-16) : "#" + m.id}</button></td>
          <td>{new Date(m.time).toLocaleString()}</td><td>{m.elapsed}</td><td>{m.count}</td><td>{m.cpu ?? "—"}</td><td>{m.reads ?? "—"}</td>
        </tr>) : filtered.map(s => <tr key={s.id} aria-selected={!!active && s.identity === active}>
          <td><button disabled={!s.identity} onClick={() => select(s.identity)}>#{s.id}</button></td>
          <td>{s.user}</td><td>{s.database}</td><td>{s.state}</td><td>{s.wait ?? "—"}</td><td>{s.blockers.join(", ") || "—"}</td><td>{s.event}</td>
        </tr>)}</tbody>
      </table>
      {!error && !loading && !(perf ? rows : filtered).length && <p>No matching visible records.</p>}
    </div>
  </>;
}
