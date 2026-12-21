import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { engineLabel, type Connection, type DbObject } from "../types";
import { FunctionIcon, ProcedureIcon, RefreshIcon, SortAscIcon, SortDescIcon, TableIcon, ViewIcon } from "./Icons";
import { objectMenu, type ObjectActions } from "./ObjectExplorer";

type Folder = "table" | "view" | "procedure" | "function";
type ColumnId = "name" | "schema" | "created" | "rowCount";

const COLUMNS: Array<{ id: ColumnId; label: string; width: number; align?: "right" }> = [
  { id: "name", label: "Name", width: 240 },
  { id: "schema", label: "Schema", width: 120 },
  { id: "created", label: "Create Date", width: 150 },
  { id: "rowCount", label: "Row Count", width: 90, align: "right" },
];

export type DetailsTarget = {
  connection: Connection;
  database: string;
  folder: Folder;
  title: string;
  objects: DbObject[];
};

export function DetailsPane(props: {
  target: DetailsTarget;
  actions: ObjectActions;
}) {
  const countable = props.target.folder === "table" || props.target.folder === "view";
  const [visible, setVisible] = useState<ColumnId[]>(
    countable ? ["name", "schema", "created", "rowCount"] : ["name", "schema", "created"],
  );
  const [sortKey, setSortKey] = useState<ColumnId | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [selected, setSelected] = useState<DbObject | null>(null);
  const [rowMenu, setRowMenu] = useState<{ x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; column: ColumnId } | null>(null);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();

  useEffect(() => {
    setQuery("");
    setSelected(null);
    setRowMenu(null);
  }, [props.target.connection.id, props.target.database, props.target.folder]);

  const rows = useMemo(() => {
    const items = props.target.objects.filter((object) => matchesQuery(object, needle));
    items.sort((left, right) => {
      const delta = sortKey ? compareColumn(left, right, sortKey) : compareNatural(left, right);
      return sortDir === "asc" ? delta : -delta;
    });
    return items;
  }, [needle, props.target.objects, sortDir, sortKey]);

  const shown = COLUMNS.filter((column) => visible.includes(column.id));

  function toggleSort(column: ColumnId, direction?: "asc" | "desc") {
    if (direction) {
      setSortKey(column);
      setSortDir(direction);
      return;
    }
    if (sortKey === column) setSortDir((current) => (current === "asc" ? "desc" : "asc"));
    else {
      setSortKey(column);
      setSortDir("asc");
    }
  }

  function toggleColumn(column: ColumnId) {
    setVisible((current) => {
      if (current.includes(column)) {
        if (current.length === 1) return current;
        return current.filter((item) => item !== column);
      }
      return COLUMNS.map((item) => item.id).filter((item) => item === column || current.includes(item));
    });
  }

  function openMenu(event: MouseEvent, column: ColumnId) {
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY, column });
  }

  const engine = props.target.connection.engine;
  const folder = props.target.folder;
  const canRename = !props.target.connection.readOnly && (folder === "table" || (folder === "procedure" && engine !== "mysql"));
  const selection = selected && rows.includes(selected) ? selected : null;

  function rename(object: DbObject) {
    setRowMenu(null);
    if (canRename) props.actions.onRenameObject(props.target.connection.id, props.target.database, object);
  }

  const place = engine === "mssql" ? `Databases\\${props.target.database}` : props.target.database;
  const path = `${props.target.connection.name} (${engineLabel(engine)})\\${place}\\${props.target.title}`;

  return (
    <div className="details" onMouseDown={() => { setMenu(null); setRowMenu(null); }}
      onKeyDown={event => { if (event.key === "Escape") setRowMenu(null); }}>
      <div className="details-path" title={path}>
        {path}
      </div>
      <div className="details-search">
        <input
          value={query}
          placeholder="Search by name or schema"
          title="Filter this list by name or schema"
          onChange={(event) => setQuery(event.target.value)}
        />
        {query ? (
          <button type="button" title="Clear search" onClick={() => setQuery("")}>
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
              onClick={() => toggleSort(column.id)}
              onContextMenu={(event) => openMenu(event, column.id)}
            >
              <span>{column.label}</span>
              {sortKey === column.id ? <span className="details-sort">{sortDir === "asc" ? "▲" : "▼"}</span> : null}
            </button>
          ))}
        </div>
        {rows.length === 0 ? (
          <div className="details-empty">{needle ? "No matching objects." : "This folder is empty."}</div>
        ) : null}
        {rows.map((object) => {
          const key = JSON.stringify([object.schema, object.name]);
          return (
            <div
              key={key}
              className={`details-row ${selection === object ? "selected" : ""}`}
              tabIndex={canRename && (selection ? selection === object : rows[0] === object) ? 0 : -1}
              onClick={() => setSelected(object)}
              onDoubleClick={() => rename(object)}
              onKeyDown={event => {
                if (canRename && event.key === "F2") {
                  event.preventDefault();
                  rename(object);
                }
              }}
              onContextMenu={event => {
                event.preventDefault();
                setSelected(object);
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
                  <span>{cellText(object, column.id)}</span>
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
        <div className="context-menu" style={{
          left: Math.max(0, Math.min(rowMenu.x, window.innerWidth - 266)),
          top: rowMenu.y <= window.innerHeight / 2 ? rowMenu.y : undefined,
          bottom: rowMenu.y > window.innerHeight / 2 ? window.innerHeight - rowMenu.y : undefined,
          width: 260, maxHeight: "50vh", overflowY: "auto",
        }}
          onMouseDown={event => event.stopPropagation()}>
          {objectMenu(props.target.connection, props.target.database, folder, selection, props.actions).map(item => (
            <button key={item.label} onClick={() => { setRowMenu(null); item.action(); }}>
              <span className="menu-label"><span className="menu-ico">{item.icon}</span>{item.label}</span>
              {item.label === "Rename" && canRename && <span className="hint">F2</span>}
            </button>
          ))}
        </div>
      ) : null}
      {menu ? (
        <div
          className="context-menu details-menu"
          style={{ left: menu.x, top: menu.y }}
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
            <button key={column.id} onClick={() => toggleColumn(column.id)}>
              <span className="mark">{visible.includes(column.id) ? "✓" : ""}</span>
              <span>{column.label}</span>
            </button>
          ))}
          <div className="menu-sep" />
          <button
            onClick={() => {
              setVisible(countable ? ["name", "schema", "created", "rowCount"] : ["name", "schema", "created"]);
              setSortKey(null);
              setSortDir("asc");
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
  if (column.id === "name") {
    return { minWidth: 140, flex: "1 1 auto", textAlign: "left" };
  }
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
  if (column === "created") return formatCreated(object.created ?? "");
  if (object.rowCount == null) return "";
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
  if (column === "rowCount") return (left.rowCount ?? -1) - (right.rowCount ?? -1);
  const a = column === "schema" ? left.schema : column === "created" ? left.created ?? "" : left.name;
  const b = column === "schema" ? right.schema : column === "created" ? right.created ?? "" : right.name;
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

function RowIcon(props: { folder: Folder }) {
  if (props.folder === "view") return <ViewIcon />;
  if (props.folder === "procedure") return <ProcedureIcon />;
  if (props.folder === "function") return <FunctionIcon />;
  return <TableIcon />;
}
