import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { engineLabel, type Connection, type DbObject } from "../types";
import { FunctionIcon, ProcedureIcon, RefreshIcon, SortAscIcon, SortDescIcon, TableIcon, ViewIcon } from "./Icons";
import { objectMenu, type ObjectActions } from "./ObjectExplorer";

type Folder = "table" | "view" | "procedure" | "function";
type ColumnId = "name" | "schema" | "created" | "rowCount" | "sizeBytes" | "modified";

const COLUMNS: Array<{ id: ColumnId; label: string; width: number; align?: "right" }> = [
  { id: "name", label: "Name", width: 240 },
  { id: "schema", label: "Schema", width: 120 },
  { id: "created", label: "Created", width: 160 },
  { id: "modified", label: "Modified", width: 160 },
  { id: "sizeBytes", label: "Size (bytes)", width: 130, align: "right" },
  { id: "rowCount", label: "Row Count", width: 90, align: "right" },
];

export type DetailsTarget = {
  connection: Connection;
  database: string;
  folder: Folder;
  title: string;
  objects: DbObject[];
};

type Sort = { id: ColumnId; dir: "asc" | "desc" };
type Layout = { visible: ColumnId[]; widths: Partial<Record<ColumnId, number>>; sort: Sort[] };
const identity = (o: DbObject) => JSON.stringify([o.kind, o.schema, o.name]);

export function DetailsPane(props: {
  onScript: (objects: DbObject[]) => void;
  onRename: (object: DbObject, name: string) => Promise<void>;
  target: DetailsTarget;
  actions: ObjectActions;
}) {
  const countable = props.target.folder === "table" || props.target.folder === "view";
  const storage = "dbm.details." + props.target.folder;
  const initial: Layout = { visible: countable ? ["name", "schema", "created", "rowCount"] : ["name", "schema", "created"], widths: {}, sort: [] };
  const [layout, setLayout] = useState<Layout>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storage) || "null");
      if (value?.visible?.includes("name") && value.widths && Array.isArray(value.sort) &&
          value.visible.every((id: string) => COLUMNS.some(c => c.id === id))) return value;
    } catch { /* use defaults */ }
    return initial;
  });
  const { visible, sort, widths } = layout;
  useEffect(() => { try { localStorage.setItem(storage, JSON.stringify(layout)); } catch { /* session only */ } }, [layout, storage]);
  const [selected, setSelected] = useState<string[]>([]);
  const [anchor, setAnchor] = useState("");
  const [edit, setEdit] = useState<{ key: string; name: string; error?: string; busy?: boolean } | null>(null);
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; column: ColumnId } | null>(null);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();

  useEffect(() => {
    setQuery("");
    setSelected([]);
    setRowMenu(null);
  }, [props.target.connection.id, props.target.database, props.target.folder]);

  const rows = useMemo(() => {
    const items = props.target.objects.filter((object) => matchesQuery(object, needle));
    items.sort((left, right) => {
      for (const { id, dir } of sort) {
        const delta = compareColumn(left, right, id);
        if (delta) return dir === "asc" ? delta : -delta;
      }
      return compareNatural(left, right);
    });
    return items;
  }, [needle, props.target.objects, sort]);

  const shown = visible.map(id => {
    const column = COLUMNS.find(c => c.id === id)!;
    return { ...column, width: widths[id] ?? column.width };
  });

  function toggleSort(id: ColumnId, direction?: Sort["dir"], append = false) {
    const existing = sort.find(s => s.id === id);
    const dir = direction ?? (existing?.dir === "asc" ? "desc" : "asc");
    const next: Sort = { id, dir };
    setLayout({ ...layout, sort: !append ? [next] : existing ? sort.map(s => s.id === id ? next : s) : [...sort, next] });
  }

  function resize(event: MouseEvent, id: ColumnId, width: number) {
    event.stopPropagation();
    event.preventDefault();
    const start = event.clientX;
    const move = (e: globalThis.MouseEvent) => setLayout(old => ({ ...old, widths: { ...old.widths, [id]: Math.max(80, width + e.clientX - start) } }));
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", () => window.removeEventListener("mousemove", move), { once: true });
  }

  function toggleColumn(column: ColumnId) {
    if (column === "name") return;
    setLayout({ ...layout, visible: visible.includes(column) ? visible.filter(id => id !== column) : [...visible, column] });
  }

  function openMenu(event: MouseEvent, column: ColumnId) {
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY, column });
  }

  const engine = props.target.connection.engine;
  const folder = props.target.folder;
  const canRename = !props.target.connection.readOnly && (folder === "table" || (folder === "procedure" && engine !== "mysql"));
  const selectionKeys = new Set(selected);
  const chosen = rows.filter(o => selectionKeys.has(identity(o)));
  const selection = chosen.length === 1 ? chosen[0] : null;

  function select(object: DbObject, event: MouseEvent) {
    const key = identity(object);
    if (edit?.key !== key && !edit?.busy) setEdit(null);
    const start = rows.findIndex(o => identity(o) === anchor);
    const end = rows.indexOf(object);
    if (event.shiftKey && start >= 0) setSelected(rows.slice(Math.min(start,end), Math.max(start,end)+1).map(identity));
    else {
      setAnchor(key);
      setSelected(event.ctrlKey || event.metaKey ? selected.includes(key) ? selected.filter(k => k !== key) : [...selected,key] : [key]);
    }
  }

  function rename(object: DbObject) {
    setRowMenu(null);
    if (canRename && chosen.length <= 1) setEdit({ key: identity(object), name: object.name });
  }

  async function submit(object: DbObject) {
    if (!edit || edit.busy) return;
    const name = edit.name.trim();
    if (name === object.name) return setEdit(null);
    if (!name || props.target.objects.some(o => o.schema === object.schema && o.name === name))
      return setEdit({ ...edit, error: name ? "Name already exists." : "A name is required." });
    setEdit({ ...edit, busy: true });
    try {
      await props.onRename(object, name);
      setSelected([identity({ ...object, name })]);
      setEdit(null);
    } catch (reason) { setEdit({ ...edit, error: String(reason) }); }
  }

  const place = engine === "mssql" ? `Databases\\${props.target.database}` : props.target.database;
  const path = `${props.target.connection.name} (${engineLabel(engine)})\\${place}\\${props.target.title}`;

  return (
    <div className="details" onMouseDown={() => { setMenu(null); setRowMenu(null); }}
      onKeyDown={event => {
        if (event.key === "Escape") {
          setRowMenu(null);
          setMenu(null);
          event.stopPropagation();
        }
      }}>
      <div className="details-path" title={path}>
        {path}
      </div>
      <div className="details-search">
        <input
          value={query}
          placeholder="Search by name or schema"
          title="Filter this list by name or schema"
          onChange={(event) => { setSelected([]); setEdit(null); setQuery(event.target.value); }}
        />
        <button disabled={!chosen.length} onClick={() => props.onScript(chosen)}>Generate Script ({chosen.length})</button>
        {query ? (
          <button type="button" title="Clear search" onClick={() => { setSelected([]); setEdit(null); setQuery(""); }}>
            Clear
          </button>
        ) : null}
        {folder === "table" || folder === "procedure" ? (
          <button type="button" disabled={!canRename || !selection}
            title={canRename ? "Rename (F2)" : props.target.connection.readOnly ? "Read-only connection" : "MySQL cannot rename stored procedures directly"}
            onClick={() => selection && rename(selection)}>Rename</button>
        ) : null}
      </div>
      <div className="details-grid">
        <div className="details-head">
          {shown.map((column) => (
            <button
              key={column.id}
              className="details-cell head"
              style={columnStyle(column)}
              draggable onDragStart={e => e.dataTransfer.setData("text/x-column", column.id)}
              onDragOver={e => e.preventDefault()} onDrop={e => {
                const from = e.dataTransfer.getData("text/x-column") as ColumnId;
                if (!visible.includes(from)) return;
                const next = visible.filter(id => id !== from);
                next.splice(visible.indexOf(column.id), 0, from);
                setLayout({ ...layout, visible: next });
              }}
              onClick={e => toggleSort(column.id, undefined, e.shiftKey)}
              onContextMenu={(event) => openMenu(event, column.id)}
            >
              <span>{column.label}</span>
              {sort.map((s,i) => s.id === column.id && <span key={s.id}>{i+1}{s.dir === "asc" ? "▲" : "▼"}</span>)}
              <span className="details-resize" draggable onDragStart={e => { e.preventDefault(); e.stopPropagation(); }}
                onMouseDown={e => resize(e,column.id,column.width)} onClick={e => e.stopPropagation()} />
            </button>
          ))}
        </div>
        {rows.length === 0 ? (
          <div className="details-empty">{needle ? "No matching objects." : "This folder is empty."}</div>
        ) : null}
        {rows.map((object) => {
          const key = identity(object);
          return (
            <div
              key={key}
              className={`details-row ${selectionKeys.has(key) ? "selected" : ""}`}
              tabIndex={0}
              onClick={e => select(object, e)}
              onDoubleClick={() => rename(object)}
              onKeyDown={event => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                  event.preventDefault();
                  if (selectionKeys.has(key) && chosen.length > 1) return;
                  const box = event.currentTarget.getBoundingClientRect();
                  setSelected([key]); setRowMenu({ x: box.left + 30, y: box.bottom });
                }
                if (canRename && chosen.length <= 1 && event.key === "F2") {
                  setSelected([key]);
                  event.preventDefault();
                  rename(object);
                }
              }}
              onContextMenu={event => {
                event.preventDefault();
                if (selected.includes(key) && chosen.length > 1) return;
                setSelected([key]);
                setRowMenu({ x: event.clientX, y: event.clientY });
              }}
            >
              {shown.map((column) => (
                <div
                  key={column.id}
                  className="details-cell"
                  style={{ ...columnStyle(column), justifyContent: column.align === "right" ? "flex-end" : "flex-start" }}
                  title={cellText(object, column.id)}
                >
                  {column.id === "name" ? <RowIcon folder={props.target.folder} /> : null}
                  {column.id === "name" && edit?.key === key ? <>
                    <input autoFocus aria-label="Rename object" value={edit.name} disabled={edit.busy}
                      onFocus={e => e.target.select()} onClick={e => e.stopPropagation()}
                      onChange={e => setEdit({ key, name: e.target.value })}
                      onKeyDown={e => {
                        e.stopPropagation();
                        if (e.key === "Escape") setEdit(null);
                        if (e.key === "Enter") void submit(object);
                      }} />
                    {edit.error && <span role="alert" title={edit.error}>{edit.error}</span>}
                  </> : <span>{cellText(object, column.id)}</span>}
                  {column.id === "name" && <button className="details-more" aria-label="Object actions"
                    disabled={chosen.length > 1 && selected.includes(key)} onClick={e => {
                      e.stopPropagation();
                      const box = e.currentTarget.getBoundingClientRect();
                      setSelected([key]); setRowMenu({x: box.left, y: box.bottom});
                    }}>⋯</button>}
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <div className="details-foot">
        <span>{props.target.title}</span>
        <span>
          {needle
            ? `${rows.length} of ${props.target.objects.length} ${props.target.objects.length === 1 ? "Item" : "Items"}`
            : `${rows.length} ${rows.length === 1 ? "Item" : "Items"}`}
        </span>
      </div>
      {rowMenu && selection ? (
        <div className="context-menu" role="menu" aria-label="Object actions" onKeyDown={event => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const items = Array.from(event.currentTarget.querySelectorAll("button"));
          const index = items.indexOf(event.target as HTMLButtonElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
            (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }} style={{
          left: Math.max(0, Math.min(rowMenu.x, window.innerWidth - 266)),
          top: rowMenu.y <= window.innerHeight / 2 ? rowMenu.y : undefined,
          bottom: rowMenu.y > window.innerHeight / 2 ? window.innerHeight - rowMenu.y : undefined,
          width: 260, maxHeight: "50vh", overflowY: "auto",
        }}
          onMouseDown={event => event.stopPropagation()}>
          {objectMenu(props.target.connection, props.target.database, folder, selection, props.actions).map((item, index) => (
            <button key={item.label} autoFocus={index === 0} role="menuitem" onClick={() => {
              setRowMenu(null);
              if (item.label === "Rename" && canRename) rename(selection);
              else item.action();
            }}>
              <span className="menu-label"><span className="menu-ico">{item.icon}</span>{item.label}</span>
              {item.label === "Rename" && canRename && <span className="hint">F2</span>}
            </button>
          ))}
        </div>
      ) : null}
      {menu ? (
        <div
          className="context-menu details-menu"
          style={{ left: Math.max(0, Math.min(menu.x, innerWidth - 235)), top: Math.max(0, Math.min(menu.y, innerHeight - 320)), maxHeight: "95vh", overflow: "auto" }}
          onMouseDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            onClick={() => {
              toggleSort(menu.column, "asc");
              setMenu(null);
            }}
          >
            <span className="menu-label"><span className="menu-ico"><SortAscIcon /></span><span>Sort Ascending</span></span>
          </button>
          <button
            onClick={() => {
              toggleSort(menu.column, "desc");
              setMenu(null);
            }}
          >
            <span className="menu-label"><span className="menu-ico"><SortDescIcon /></span><span>Sort Descending</span></span>
          </button>
          <div className="menu-sep" />
          {COLUMNS.map((column) => (
            <button key={column.id} disabled={column.id === "name"} onClick={() => toggleColumn(column.id)}>
              <span className="mark">{visible.includes(column.id) ? "✓" : ""}</span>
              <span>{column.label}</span>
            </button>
          ))}
          <div className="menu-sep" />
          <button onClick={() => {
              setLayout(initial);
              setMenu(null);
            }}
          >
            <span className="menu-label"><span className="menu-ico"><RefreshIcon /></span><span>Reset View</span></span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

function columnStyle(column: { id: ColumnId; width: number; align?: "right" }): {
  width?: number;
  minWidth: number;
  flex: string;
  textAlign: "left" | "right";
} {
  return { width: column.width, minWidth: column.width, flex: "none", textAlign: column.align ?? "left" };
}

function formatCreated(value: string): string {
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(trimmed);
  if (!match) return trimmed;
  const hour24 = Number(match[4]);
  const hour = hour24 % 12 || 12;
  const suffix = hour24 < 12 ? "AM" : "PM";
  return `${Number(match[2])}/${Number(match[3])}/${match[1]} ${hour}:${match[5]} ${suffix}`;
}

function cellText(object: DbObject, column: ColumnId): string {
  if (column === "name") return object.name;
  if (column === "schema") return object.schema;
  if (column === "created") return object.created ? formatCreated(object.created) : "—";
  if (column === "modified") return object.modified ? formatCreated(object.modified) : "—";
  if (column === "sizeBytes") return object.sizeBytes?.toLocaleString() ?? "—";
  if (object.rowCount == null) return "—";
  return object.rowCount.toLocaleString("en-US");
}

function matchesQuery(object: DbObject, needle: string): boolean {
  if (!needle) return true;
  const name = object.name.toLowerCase();
  const schema = object.schema.toLowerCase();
  return name.includes(needle) || schema.includes(needle) || `${schema}.${name}`.includes(needle);
}

function compareNatural(left: DbObject, right: DbObject): number {
  const schema = left.schema.localeCompare(right.schema, undefined, { sensitivity: "base" });
  if (schema !== 0) return schema;
  return left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true });
}

function compareColumn(left: DbObject, right: DbObject, column: ColumnId): number {
  if (column === "sizeBytes") return (left.sizeBytes ?? -1) - (right.sizeBytes ?? -1);
  if (column === "created" || column === "modified") return (Date.parse(left[column] || "") || 0) - (Date.parse(right[column] || "") || 0);
  if (column === "rowCount") return (left.rowCount ?? -1) - (right.rowCount ?? -1);
  const a = column === "schema" ? left.schema : left.name;
  const b = column === "schema" ? right.schema : right.name;
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

function RowIcon(props: { folder: Folder }) {
  if (props.folder === "view") return <ViewIcon />;
  if (props.folder === "procedure") return <ProcedureIcon />;
  if (props.folder === "function") return <FunctionIcon />;
  return <TableIcon />;
}
