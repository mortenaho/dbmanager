import { useEffect, useRef, useState } from "react";
import { executeSql, listAllColumns, listObjects } from "../api";
import { dependencySql, neighbors, parseSearch, searchTargets, type Location } from "../sql/explorer";
import { schemaCatalogSql } from "../sql/schemas";
import { errorText, type Connection, type DbObject } from "../types";

type Props = {
  connections: Connection[];
  current: { connectionId: string; database: string } | null;
  filter: string;
  dependency: Location | null;
  close: () => void;
  reveal: (location: Location, objects?: DbObject[]) => void;
};

export function ExplorerResults({ connections, current, filter, dependency, close, reveal }: Props) {
  const [scope, setScope] = useState("database");
  const [sources, setSources] = useState(false);
  const [hits, setHits] = useState<Location[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [limit, setLimit] = useState(100);
  const stop = useRef<AbortController | null>(null);
  const catalogs = useRef(new Map<string, DbObject[]>());
  const connectionId = current?.connectionId;
  const database = current?.database;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    stop.current = controller;
    setHits([]); setErrors([]); setLimit(100);
    catalogs.current.clear();
    const query = parseSearch(filter);
    if (!dependency && !query) {
      setStatus("Try table:, sp:, view:, function:, column: or schema: followed by a name.");
      return;
    }
    const targets = dependency ? [dependency] : searchTargets(connections, connectionId ? {connectionId, database: database || ""} : null, scope);
    if (!targets.length) { setStatus("Select a database first."); return; }
    let done = 0, found = 0, failed = 0;
    setStatus("Searching 0 / " + targets.length);
    async function search() {
      // One in-flight catalog call per server. Stop prevents subsequent requests.
      await Promise.all([...new Set(targets.map(t => t.connection))].map(async connection => {
        for (const {database} of targets.filter(t => t.connection === connection)) {
          if (signal.aborted) return;
          const id = connection.id;
          const path = connection.name + " / " + database;
          try {
            if (connection.offline) throw new Error("Offline — reconnect first.");
            const results: Location[] = [];
            const catalog = async (sql: string) => {
              const result = await executeSql(id, database, sql, 10000);
              const error = result.messages.find(m => m.level === "error");
              if (error) throw new Error(error.text);
              const grid = result.resultSets[0];
              if (grid?.truncated && !signal.aborted) setErrors(old => [...old, path + ": partial metadata"]);
              return grid?.rows ?? [];
            };
            if (!dependency && query?.kind === "schema") {
              const names = connection.engine === "mysql" ? [database] :
                (await catalog(schemaCatalogSql(connection.engine))).map(row => row[0] || "");
              for (const name of names) if (name.toLowerCase().includes(query.term))
                results.push({connection, database, object: {kind:"schema", schema:name, name}});
            } else {
              const objects = await listObjects(id, database);
              if (signal.aborted) return;
              catalogs.current.set(JSON.stringify([id,database]), objects);
              if (dependency) {
                const edges = await catalog(dependencySql(connection.engine));
                for (const object of neighbors(edges, objects, dependency.object, sources)) results.push({connection,database,object});
              } else if (query?.kind === "column") {
                const parents = new Map(objects.filter(o => ["table","view"].includes(o.kind)).map(o => [JSON.stringify([o.schema,o.name]),o]));
                for (const column of await listAllColumns(id, database)) {
                  const object = parents.get(JSON.stringify([column.schema,column.table]));
                  if (object && column.name.toLowerCase().includes(query.term)) results.push({connection,database,object,column:column.name});
                }
              } else if (query) {
                for (const object of objects) if ((query.kind === "all" || query.kind === object.kind) &&
                  (object.schema + "." + object.name).toLowerCase().includes(query.term)) results.push({connection,database,object});
              }
            }
            if (signal.aborted) return;
            found += results.length;
            setHits(old => old.concat(results));
          } catch (reason) {
            if (signal.aborted) return;
            failed++;
            const message = errorText(reason);
            const category = /denied|permission|privilege|not authorized|42501/i.test(message) ? "Permission denied" :
              /offline|connection|network|timeout|timed out|socket/i.test(message) ? "Connection error" : "Catalog error";
            setErrors(old => [...old, path + " — " + category + ": " + message]);
          }
          setStatus("Searching " + (++done) + " / " + targets.length);
        }
      }));
      if (!signal.aborted) setStatus(found ? found + " results" : failed ? "Search incomplete" : "No matches");
    }
    const timer = window.setTimeout(search, dependency ? 0 : 280);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [connections, connectionId, database, filter, scope, dependency, sources]);

  return <section className="explorer-results">
    <div>
      {dependency ? <select aria-label="Dependency direction" value={sources ? "sources" : "consumers"} onChange={e => setSources(e.target.value === "sources")}>
        <option value="consumers">Consumers</option><option value="sources">Sources</option>
      </select> : <select aria-label="Search scope" value={scope} onChange={e => setScope(e.target.value)}>
        <option value="database">Current database</option><option value="server">Current server</option><option value="all">All connections</option>
      </select>}
      {status.startsWith("Searching") && <button onClick={() => { stop.current?.abort(); setStatus("Stopped"); }}>Stop</button>}
      <button onClick={close} aria-label="Close results">×</button>
    </div>
    {dependency && <p>{dependency.object.schema}.{dependency.object.name} · Direct links only. Dynamic SQL, routines and restricted metadata may be missing.</p>}
    <small role="status">{status}</small>
    {errors.map((error,i) => <p role="alert" key={i}>{error}</p>)}
    {hits.slice(0,limit).map((hit,i) => <button key={i} onClick={() => reveal(hit, catalogs.current.get(JSON.stringify([hit.connection.id,hit.database])))}>
      <strong>{hit.column ? "column" : hit.object.kind}</strong> {hit.object.schema}{hit.object.kind !== "schema" && "." + hit.object.name}{hit.column && "." + hit.column}
      <small>{hit.connection.name} / {hit.database}</small>
    </button>)}
    {hits.length > limit && <button onClick={() => setLimit(limit + 100)}>Show more</button>}
  </section>;
}
