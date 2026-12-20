import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { executeSql, listColumns, listObjects } from "../api";
import {
  errorText,
  defaultSchema,
  objectTabTitle,
  selectTopSql,
  type ColumnInfo,
  type Connection,
  type DbObject,
  type EngineKind,
} from "../types";
import {
  BackupIcon,
  ColumnIcon,
  DatabaseIcon,
  DeleteIcon,
  DesignIcon,
  DisconnectIcon,
  FolderIcon,
  FunctionIcon,
  InsertIcon,
  NewQueryIcon,
  NewTableIcon,
  PlugIcon,
  PrimaryKeyIcon,
  ProcedureIcon,
  RefreshIcon,
  RenameIcon,
  ScriptBothIcon,
  ScriptIcon,
  SelectRowsIcon,
  ServerIcon,
  SqlServerLogo,
  PostgreSqlLogo,
  MySqlLogo,
  TableIcon,
  ViewIcon,
} from "./Icons";

import { SchemaDialog, type SchemaAction } from "./SchemaDialog";
import { schemaCatalogSql, type SchemaInfo } from "../sql/schemas";

type Props = {
  width: number;
  connections: Connection[];
  filter: string;
  reloadKey: number;
  onFilter: (value: string) => void;
  onConnect: () => void;
  onDisconnect: (connectionId: string) => void;
  onRefresh: (connectionId: string) => void;
  onNewQuery: (connectionId: string, database: string) => void;
  onSelectTop: (connectionId: string, database: string, sql: string, title?: string) => void;
  onSelectContext: (connectionId: string, database: string) => void;
  onRenameDatabase: (connectionId: string, database: string) => void;
  onDropObject: (connection: Connection, database: string, object: DbObject) => void;
  onRenameObject: (connectionId: string, database: string, object: DbObject) => void;
  onCreateDatabase: (connectionId: string) => void;
  onFullBackup: (connectionId: string, database: string) => void;
  onDesignTable: (connectionId: string, database: string, schema: string, name: string) => void;
  onScriptRoutine: (connectionId: string, database: string, object: DbObject) => void;
  onGenerateScript: (
    connectionId: string,
    database: string,
    object: DbObject | null,
    mode: "create" | "insert" | "both" | "schema" | "backup",
  ) => void;
  onShowDetails: (target: {
    connection: Connection;
    database: string;
    folder: "table" | "view" | "procedure" | "function";
    title: string;
    objects: DbObject[];
  }, activate?: boolean) => void;
};

type MenuState = {
  x: number;
  y: number;
  items: Array<{ label: string; icon: ReactNode; action: () => void }>;
};

export type ObjectActions = Pick<Props,
  "onNewQuery" | "onSelectTop" | "onDesignTable" | "onRenameObject" | "onDropObject" | "onScriptRoutine" | "onGenerateScript"
>;

export function objectMenu(
  connection: Connection, database: string, folder: ObjectFolder, object: DbObject, actions: ObjectActions,
): MenuState["items"] {
  const { id, engine } = connection;
  const { schema, name } = object;
  const routine = folder === "procedure" || folder === "function";
  const script = (mode: "create" | "insert" | "both" | "schema") =>
    actions.onGenerateScript(id, database, object, mode);
  const items: MenuState["items"] = [];
  if (folder === "table") {
    items.push({ label: "Design", icon: <DesignIcon />, action: () => actions.onDesignTable(id, database, schema, name) });
  }
  items.push({
    label: "Edit / Script as CREATE", icon: <ScriptIcon />,
    action: () => routine ? actions.onScriptRoutine(id, database, object) : script("create"),
  });
  if (!routine || engine === "mssql" || (folder === "procedure" && engine === "postgres")) {
    items.push({ label: "Rename", icon: <RenameIcon />, action: () => actions.onRenameObject(id, database, object) });
  }
  if (!routine) {
    items.push({
      label: engine === "mssql" ? "Select Top 1000 Rows" : "Select First 1000 Rows",
      icon: <SelectRowsIcon />,
      action: () => actions.onSelectTop(id, database, selectTopSql(engine, schema, name), objectTabTitle(engine, schema, name)),
    });
  }
  if (folder === "table") {
    items.push(
      { label: "Script as INSERT", icon: <InsertIcon />, action: () => script("insert") },
      { label: "Script as CREATE and INSERT", icon: <ScriptBothIcon />, action: () => script("both") },
      { label: "Generate Script...", icon: <ScriptIcon />, action: () => script("schema") },
    );
  }
  items.push({ label: "New Query", icon: <NewQueryIcon />, action: () => actions.onNewQuery(id, database) });
  if ((folder === "table" || folder === "procedure") && object.kind === folder) {
    items.push({
      label: folder === "table" ? "Delete Table..." : "Delete Stored Procedure...",
      icon: <DeleteIcon />,
      action: () => actions.onDropObject(connection, database, object),
    });
  }
  return connection.readOnly ? items.filter(item => item.label !== "Rename" && !item.label.startsWith("Delete ")) : items;
}

export function ObjectExplorer({
  width,
  connections,
  filter,
  reloadKey,
  onFilter,
  onConnect,
  onDisconnect,
  onRefresh,
  onNewQuery,
  onSelectTop,
  onSelectContext,
  onRenameDatabase,
  onRenameObject,
  onDropObject,
  onCreateDatabase,
  onFullBackup,
  onDesignTable,
  onScriptRoutine,
  onGenerateScript,
  onShowDetails,
}: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState("");
  const [objects, setObjects] = useState<Record<string, DbObject[]>>({});
  const [schemas, setSchemas] = useState<Record<string, SchemaInfo[]>>({});
  const [schemaAction, setSchemaAction] = useState<SchemaAction | null>(null);
  const [columns, setColumns] = useState<Record<string, ColumnInfo[]>>({});
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const connectionsRef = useRef(connections);
  const expandedRef = useRef(expanded);
  const objectsRef = useRef(objects);
  const loadingRef = useRef(loading);
  const shownFolder = useRef<{
    connectionId: string;
    database: string;
    folder: "table" | "view" | "procedure" | "function";
    title: string;
  } | null>(null);
  const showDetailsRef = useRef(onShowDetails);
  showDetailsRef.current = onShowDetails;
  connectionsRef.current = connections;
  expandedRef.current = expanded;
  objectsRef.current = objects;
  loadingRef.current = loading;

  useEffect(() => {
    const close = (event: globalThis.MouseEvent) => {
      // Right-click opens the explorer menu; ignore it so WebKit/Tauri
      // platforms that only deliver mousedown still keep the menu open.
      if (event.button === 2) return;
      const target = event.target;
      if (target instanceof Element && target.closest(".context-menu")) return;
      setMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(null);
        return;
      }
      const root = menuRef.current;
      if (!root) return;
      const items = [...root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
      if (items.length === 0) return;
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        event.preventDefault();
      }
      if (event.key === "ArrowDown") items[(index + 1 + items.length) % items.length].focus();
      else if (event.key === "ArrowUp") items[(index <= 0 ? items.length : index) - 1].focus();
      else if (event.key === "Home") items[0].focus();
      else if (event.key === "End") items[items.length - 1].focus();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [menu]);

  function toggle(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function loadObjects(connection: Connection, database: string, force = false) {
    const key = `${connection.id}:${database}`;
    if (!force && (objectsRef.current[key] || loadingRef.current.has(key))) return;
    loadingRef.current = new Set(loadingRef.current).add(key);
    setLoading(loadingRef.current);
    try {
      const rows = await listObjects(connection.id, database);
      setObjects((current) => {
        const next = { ...current, [key]: rows };
        objectsRef.current = next;
        return next;
      });
      setErrors((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    } catch (reason) {
      setErrors((current) => ({ ...current, [key]: errorText(reason) }));
    } finally {
      setLoading((current) => {
        const next = new Set(current);
        next.delete(key);
        loadingRef.current = next;
        return next;
      });
    }
  }

  async function loadSchemas(connection: Connection, database: string) {
    if (connection.engine === "mysql") return;
    const key = `schemas:${connection.id}:${database}`;
    if (loadingRef.current.has(key)) return;
    loadingRef.current = new Set(loadingRef.current).add(key);
    setLoading(loadingRef.current);
    setErrors((current) => { const next = { ...current }; delete next[key]; return next; });
    try {
      const result = await executeSql(connection.id, database, schemaCatalogSql(connection.engine), 10000);
      const failed = result.messages.find((message) => message.level === "error");
      if (failed) throw new Error(failed.text);
      setSchemas((current) => ({ ...current, [`${connection.id}:${database}`]:
        (result.resultSets[0]?.rows ?? []).map((row) => ({ name: row[0] ?? "", owner: row[1] ?? "" })) }));
    } catch (reason) {
      setErrors((current) => ({ ...current, [key]: errorText(reason) }));
    } finally {
      loadingRef.current = new Set(loadingRef.current);
      loadingRef.current.delete(key);
      setLoading(loadingRef.current);
    }
  }

  useEffect(() => {
    const term = filter.trim();
    if (!term) return;
    const handle = window.setTimeout(() => {
      for (const connection of connectionsRef.current) {
        for (const database of connection.databases) {
          void loadObjects(connection, database);
        }
      }
    }, 200);
    return () => window.clearTimeout(handle);
  }, [filter, connections]);

  useEffect(() => {
    if (reloadKey === 0) return;
    setObjects({});
    setColumns({});
    for (const connection of connectionsRef.current) {
      for (const database of connection.databases) {
        const details = shownFolder.current;
        if (expandedRef.current.has(`db:${connection.id}:${database}`) ||
            (details?.connectionId === connection.id && details.database === database)) {
          void loadObjects(connection, database, true);
        }
      }
    }
  }, [reloadKey]);

  async function loadColumns(connection: Connection, database: string, object: DbObject) {
    const key = `${connection.id}:${database}:${object.schema}.${object.name}`;
    if (columns[key] || loading.has(key)) return;
    setLoading((current) => new Set(current).add(key));
    try {
      const rows = await listColumns(connection.id, database, object.schema, object.name);
      setColumns((current) => ({ ...current, [key]: rows }));
    } catch (reason) {
      setErrors((current) => ({ ...current, [key]: errorText(reason) }));
    } finally {
      setLoading((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  function openMenu(event: MouseEvent, items: MenuState["items"]) {
    event.preventDefault();
    event.stopPropagation();
    // Keep the menu inside the visible application window (including high-DPI Tauri windows).
    const x = Math.max(6, Math.min(event.clientX, window.innerWidth - 286));
    const y = Math.max(6, Math.min(event.clientY, window.innerHeight - Math.min(420, items.length * 30 + 8)));
    setMenu({ x, y, items });
  }

  const needle = filter.trim().toLowerCase();
  const rows = useMemo(
    () =>
      buildTree({
        connections,
        needle,
        expanded,
        objects,
        schemas,
        columns,
        loading,
        errors,
      }),
    [columns, connections, errors, expanded, loading, needle, objects, schemas],
  );
  const treeRef = useRef<HTMLDivElement>(null);
  const [startIndex, setStartIndex] = useState(0);
  const [viewport, setViewport] = useState(480);

  useEffect(() => {
    setStartIndex(0);
    if (treeRef.current) treeRef.current.scrollTop = 0;
  }, [needle]);

  useEffect(() => {
    const node = treeRef.current;
    if (!node) return;
    const measure = () => setViewport(node.clientHeight || 480);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [connections.length]);

  const start = needle ? 0 : clampTreeStart(rows.length, startIndex, viewport);
  const visibleCount = needle ? rows.length : Math.ceil(viewport / TREE_ROW) + TREE_OVERSCAN * 2;
  const visible = rows.slice(start, start + visibleCount);

  function publishDetails(
    connection: Connection,
    database: string,
    folder: "table" | "view" | "procedure" | "function",
    title: string,
    source: Record<string, DbObject[]>,
  ) {
    shownFolder.current = { connectionId: connection.id, database, folder, title };
    showDetailsRef.current({
      connection,
      database,
      folder,
      title,
      objects: (source[`${connection.id}:${database}`] ?? []).filter((object) => object.kind === folder),
    });
  }

  useEffect(() => {
    const current = shownFolder.current;
    if (!current) return;
    const connection = connections.find((item) => item.id === current.connectionId);
    if (!connection) return;
    showDetailsRef.current({
      connection,
      database: current.database,
      folder: current.folder,
      title: current.title,
      objects: (objects[`${current.connectionId}:${current.database}`] ?? []).filter((object) => object.kind === current.folder),
    }, false);
  }, [connections, objects]);

  function onRowClick(item: TreeItem) {
    setSelected(item.id);
    if (!item.canExpand) {
      if (item.kind.type === "object") onSelectContext(item.kind.connection.id, item.kind.database);
      if (item.kind.type === "schema") onSelectContext(item.kind.connection.id, item.kind.database);
      return;
    }
    const opening = !item.open;
    toggle(item.id);
    if (item.kind.type === "server") {
      onSelectContext(item.kind.connection.id, item.kind.connection.database);
    } else if (item.kind.type === "database") {
      onSelectContext(item.kind.connection.id, item.kind.database);
      if (opening) void loadObjects(item.kind.connection, item.kind.database);
    } else if (item.kind.type === "schemas") {
      onSelectContext(item.kind.connection.id, item.kind.database);
      if (opening) void loadSchemas(item.kind.connection, item.kind.database);
    } else if (item.kind.type === "folder") {
      const { connection, database } = item.kind;
      onSelectContext(connection.id, database);
      if (!objects[`${connection.id}:${database}`]) void loadObjects(connection, database);
    } else if (item.kind.type === "object" && opening) {
      void loadColumns(item.kind.connection, item.kind.database, item.kind.object);
    }
  }

  function onRowMenu(event: MouseEvent, item: TreeItem) {
    setSelected(item.id);
    if (item.kind.type === "schemas" || item.kind.type === "schema") {
      const { connection, database } = item.kind;
      const schema = item.kind.type === "schema" ? item.kind.schema : undefined;
      openMenu(event, [
        { label: "New Schema", icon: <InsertIcon />, action: () => setSchemaAction({ connection, database, mode: "create" }) },
        ...(schema ? [
          { label: "Change Owner...", icon: <RenameIcon />, action: () => setSchemaAction({ connection, database, schema, mode: "owner" }) },
          ...(connection.engine === "postgres" ? [{ label: "Rename...", icon: <RenameIcon />, action: () => setSchemaAction({ connection, database, schema, mode: "rename" }) }] : []),
          { label: "Delete...", icon: <DisconnectIcon />, action: () => setSchemaAction({ connection, database, schema, mode: "delete" }) },
          { label: "New Table", icon: <NewTableIcon />, action: () => onDesignTable(connection.id, database, schema.name, "") },
        ] : []),
        { label: "Refresh", icon: <RefreshIcon />, action: () => void loadSchemas(connection, database) },
      ]);
    } else if (item.kind.type === "server") {
      const connection = item.kind.connection;
      openMenu(event, [
        { label: "New Query", icon: <NewQueryIcon />, action: () => onNewQuery(connection.id, connection.database) },
        { label: "New Database", icon: <DatabaseIcon />, action: () => onCreateDatabase(connection.id) },
        { label: "Refresh", icon: <RefreshIcon />, action: () => refreshConnection(connection.id) },
        { label: "Disconnect", icon: <DisconnectIcon />, action: () => onDisconnect(connection.id) },
      ]);
    } else if (item.kind.type === "database") {
      const { connection, database } = item.kind;
      openMenu(event, [
        { label: "New Query", icon: <NewQueryIcon />, action: () => onNewQuery(connection.id, database) },
        { label: "New Table", icon: <NewTableIcon />, action: () => onDesignTable(connection.id, database, defaultSchema(connection.engine, database), "") },
        { label: "Generate Scripts...", icon: <ScriptIcon />, action: () => onGenerateScript(connection.id, database, null, "schema") },
        ...(connection.engine === "mssql" ? [{ label: "Full Backup (.bak)...", icon: <BackupIcon />, action: () => onFullBackup(connection.id, database) }] : []),
        { label: "Rename", icon: <RenameIcon />, action: () => onRenameDatabase(connection.id, database) },
        { label: "Refresh", icon: <RefreshIcon />, action: () => refreshConnection(connection.id) },
      ]);
    } else if (item.kind.type === "folder") {
      const { connection, database, folder, title } = item.kind;
      const items =
        folder === "table"
          ? [
              {
                label: "New Table",
                icon: <NewTableIcon />,
                action: () => onDesignTable(connection.id, database, defaultSchema(connection.engine, database), ""),
              },
            ]
          : [];
      openMenu(event, [
        ...items,
        {
          label: "View Details",
          icon: folder === "view" ? <ViewIcon /> : folder === "procedure" ? <ProcedureIcon /> : folder === "function" ? <FunctionIcon /> : <TableIcon />,
          action: () => publishDetails(connection, database, folder, title, objects),
        },
        { label: "Refresh", icon: <RefreshIcon />, action: () => refreshConnection(connection.id) },
      ]);
    } else if (item.kind.type === "object") {
      const { connection, database, object, folder } = item.kind;
      openMenu(event, objectMenu(connection, database, folder, object, {
        onNewQuery, onSelectTop, onDesignTable, onRenameObject, onDropObject, onScriptRoutine, onGenerateScript,
      }));
    }
  }

  function refreshConnection(connectionId: string) {
    setObjects((current) => {
      const next = { ...current };
      Object.keys(next).forEach((key) => {
        if (key.startsWith(`${connectionId}:`)) delete next[key];
      });
      return next;
    });
    setColumns((current) => {
      const next = { ...current };
      Object.keys(next).forEach((key) => {
        if (key.startsWith(`${connectionId}:`)) delete next[key];
      });
      return next;
    });
    for (const connection of connectionsRef.current.filter((item) => item.id === connectionId)) {
      for (const database of connection.databases) {
        if (expandedRef.current.has(`schemas:${connectionId}:${database}`)) void loadSchemas(connection, database);
      }
    }
    onRefresh(connectionId);
  }

  return (
    <aside className="explorer" style={{ width }}>
      <div className="explorer-caption">
        <span>Connections</span>
        <div className="explorer-tools">
          <button title="Connect" onClick={onConnect}>
            <PlugIcon />
          </button>
          <button
            title="Refresh"
            onClick={() => {
              setObjects({});
              setColumns({});
              connections.forEach((connection) => refreshConnection(connection.id));
            }}
          >
            <RefreshIcon />
          </button>
        </div>
      </div>
      <div className="servers-heading">Servers</div>
      <input
        className="explorer-filter"
        placeholder="Search tables and procedures"
        title="Find a table or stored procedure by name"
        value={filter}
        onChange={(event) => onFilter(event.target.value)}
      />
      <div
        className="tree"
        ref={treeRef}
        onScroll={(event) => {
          if (needle) return;
          const next = Math.max(0, Math.floor(event.currentTarget.scrollTop / TREE_ROW) - TREE_OVERSCAN);
          setStartIndex((current) => (current === next ? current : next));
        }}
      >
        {connections.length === 0 ? (
          <button className="add-server" onClick={onConnect}>Add Connection</button>
        ) : (
          <div className="tree-canvas" style={{ height: rows.length * TREE_ROW }}>
            <div className="tree-window" style={{ top: start * TREE_ROW }}>
              {visible.map((item) => (
                <TreeRow
                  key={item.id}
                  item={item}
                  selected={selected === item.id}
                  onClick={() => onRowClick(item)}
                  onDoubleClick={
                    // Second click is swallowed so a double-click does not collapse the node or open a query.
                    item.kind.type === "database" || item.kind.type === "object" ? ignoreDoubleClick : undefined
                  }
                  onContextMenu={
                    item.kind.type === "server" ||
                    item.kind.type === "database" ||
                    item.kind.type === "schemas" ||
                    item.kind.type === "schema" ||
                    item.kind.type === "folder" ||
                    item.kind.type === "object"
                      ? (event) => onRowMenu(event, item)
                      : undefined
                  }
                />
              ))}
            </div>
          </div>
        )}
      </div>
      {menu ? (
        <div ref={menuRef} className="context-menu" role="menu" aria-label="Object actions" aria-orientation="vertical" style={{ left: menu.x, top: menu.y }} onMouseDown={(event) => event.stopPropagation()}>
          {menu.items.map((item) => (
            <button
              type="button"
              role="menuitem"
              key={item.label}
              onClick={() => {
                setMenu(null);
                item.action();
              }}
            >
              <span className="menu-label">
                <span className="menu-ico">{item.icon}</span>
                <span>{item.label}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {schemaAction ? <SchemaDialog key={`${schemaAction.connection.id}:${schemaAction.database}:${schemaAction.mode}:${schemaAction.schema?.name ?? ""}`} action={schemaAction}
        onClose={() => setSchemaAction(null)} onSaved={() => {
          void loadSchemas(schemaAction.connection, schemaAction.database);
          void loadObjects(schemaAction.connection, schemaAction.database, true);
          setSchemaAction(null);
        }} /> : null}
    </aside>
  );
}

const TREE_ROW = 22;
const TREE_OVERSCAN = 10;

function clampTreeStart(rowCount: number, index: number, viewport: number): number {
  if (rowCount <= 0) return 0;
  const page = Math.max(1, Math.ceil(viewport / TREE_ROW));
  // A short list must start at the top. A stale scroll index otherwise draws
  // the rows below the viewport, so a search looks like it found nothing.
  if (rowCount <= page + TREE_OVERSCAN) return 0;
  const maxStart = Math.max(0, rowCount - page);
  return Math.min(Math.max(0, index), maxStart);
}

type IconName = "server" | "database" | "folder" | "table" | "view" | "procedure" | "function" | "column" | "primaryKey" | "none";

const ICONS: Record<IconName, ReactNode> = {
  server: <ServerIcon />,
  database: <DatabaseIcon />,
  folder: <FolderIcon />,
  table: <TableIcon />,
  view: <ViewIcon />,
  procedure: <ProcedureIcon />,
  function: <FunctionIcon />,
  column: <ColumnIcon />,
  primaryKey: <PrimaryKeyIcon />,
  none: null,
};

type NodeKind =
  | { type: "server"; connection: Connection }
  | { type: "database"; connection: Connection; database: string }
  | {
      type: "folder";
      connection: Connection;
      database: string;
      folder: ObjectFolder;
      title: string;
    }
  | { type: "object"; connection: Connection; database: string; object: DbObject; folder: ObjectFolder }
  | { type: "schemas"; connection: Connection; database: string }
  | { type: "schema"; connection: Connection; database: string; schema: SchemaInfo }
  | { type: "column" }
  | { type: "status" };

type ObjectFolder = "table" | "view" | "procedure" | "function";

type TreeItem = {
  id: string;
  depth: number;
  label: string;
  icon: IconName;
  canExpand: boolean;
  open: boolean;
  tone?: "status" | "error";
  kind: NodeKind;
};

function buildTree(input: {
  connections: Connection[];
  needle: string;
  expanded: Set<string>;
  objects: Record<string, DbObject[]>;
  schemas: Record<string, SchemaInfo[]>;
  columns: Record<string, ColumnInfo[]>;
  loading: Set<string>;
  errors: Record<string, string>;
}): TreeItem[] {
  const rows: TreeItem[] = [];
  for (const connection of input.connections) {
    const serverId = `server:${connection.id}`;
    const serverOpen = input.expanded.has(serverId) || Boolean(input.needle);
    rows.push({
      id: serverId,
      depth: 0,
      label: `${connection.name} (${engineLabel(connection.engine)})`,
      icon: "server",
      canExpand: true,
      open: serverOpen,
      kind: { type: "server", connection },
    });
    if (!serverOpen) continue;
    let pending = 0;
    let shown = 0;
    for (const database of connection.databases) {
      const key = `${connection.id}:${database}`;
      const loaded = Object.prototype.hasOwnProperty.call(input.objects, key);
      const items = input.objects[key] ?? [];
      const labelHit = !input.needle || database.toLowerCase().includes(input.needle);
      const objectHit =
        Boolean(input.needle) && items.some((object) => matchesObject(object, input.needle, connection.engine));
      if (input.needle && !loaded && !input.errors[key]) {
        pending += 1;
        continue;
      }
      if (input.needle && loaded && !labelHit && !objectHit && !input.errors[key]) continue;
      shown += 1;
      const dbId = `db:${connection.id}:${database}`;
      const dbOpen = input.expanded.has(dbId) || objectHit;
      rows.push({
        id: dbId,
        depth: 1,
        label: database,
        icon: "database",
        canExpand: true,
        open: dbOpen,
        kind: { type: "database", connection, database },
      });
      if (!dbOpen) continue;
      if (input.errors[key]) {
        rows.push(statusRow(`error:${key}`, 2, input.errors[key], "error"));
      }
      if (input.loading.has(key)) {
        rows.push(statusRow(`loading:${key}`, 2, "Loading...", "status"));
      }
      const objectNeedle = objectHit ? input.needle : "";
      pushFolder(rows, input, connection, database, key, "Tables", "tables", "table", items, objectNeedle);
      pushFolder(rows, input, connection, database, key, "Views", "views", "view", items, objectNeedle);
      pushFolder(rows, input, connection, database, key, "Stored Procedures", "procedures", "procedure", items, objectNeedle);
      pushFolder(rows, input, connection, database, key, "Functions", "functions", "function", items, objectNeedle);
      if (connection.engine !== "mysql") {
        const id = `schemas:${key}`;
        const open = input.expanded.has(id);
        rows.push({ id, depth: 2, label: "Schemas", icon: "folder", canExpand: true, open, kind: { type: "schemas", connection, database } });
        if (open) {
          if (input.loading.has(id)) rows.push(statusRow(`loading:${id}`, 3, "Loading schemas...", "status"));
          if (input.errors[id]) rows.push(statusRow(`error:${id}`, 3, input.errors[id], "error"));
          for (const schema of input.schemas[key] ?? []) {
            rows.push({ id: `${id}:${schema.name}`, depth: 3, label: schema.owner ? `${schema.name} (${schema.owner})` : schema.name,
              icon: "folder", canExpand: false, open: false, kind: { type: "schema", connection, database, schema } });
          }
        }
      }
    }
    if (input.needle && pending > 0) {
      rows.push(statusRow(`search:${connection.id}`, 1, pending === 1 ? "Searching 1 database..." : `Searching ${pending} databases...`, "status"));
    } else if (input.needle && shown === 0) {
      rows.push(statusRow(`none:${connection.id}`, 1, "No matching tables or procedures.", "status"));
    }
  }
  return rows;
}

function matchesObject(object: DbObject, needle: string, engine: EngineKind): boolean {
  if (object.kind !== "table" && object.kind !== "view" && object.kind !== "procedure" && object.kind !== "function") {
    return false;
  }
  const name = object.name.toLowerCase();
  const qualified = engine === "mysql" ? name : `${object.schema.toLowerCase()}.${name}`;
  return name.includes(needle) || qualified.includes(needle);
}

function pushFolder(
  rows: TreeItem[],
  input: {
    expanded: Set<string>;
    columns: Record<string, ColumnInfo[]>;
    loading: Set<string>;
    errors: Record<string, string>;
  },
  connection: Connection,
  database: string,
  key: string,
  title: string,
  folderId: string,
  folder: ObjectFolder,
  items: DbObject[],
  needle: string,
) {
  const listed = items.filter((object) => {
    if (object.kind !== folder) return false;
    return !needle || matchesObject(object, needle, connection.engine);
  });
  if (needle && listed.length === 0) return;
  const id = `${folderId}:${key}`;
  const open = Boolean(needle) || input.expanded.has(id);
  rows.push({
    id,
    depth: 2,
    label: needle ? `${title} (${listed.length})` : title,
    icon: "folder",
    canExpand: true,
    open,
    kind: { type: "folder", connection, database, folder, title },
  });
  if (!open) return;
  for (const object of listed) {
    const objectId = `obj:${connection.id}:${database}:${object.schema}.${object.name}`;
    const columnKey = `${connection.id}:${database}:${object.schema}.${object.name}`;
    const routine = folder === "procedure" || folder === "function";
    const objectOpen = !routine && input.expanded.has(objectId);
    const qualified = connection.engine === "mysql" ? object.name : `${object.schema}.${object.name}`;
    rows.push({
      id: objectId,
      depth: 3,
      label: qualified,
      icon: folder,
      canExpand: !routine,
      open: objectOpen,
      kind: { type: "object", connection, database, object, folder },
    });
    if (!objectOpen) continue;
    if (input.loading.has(columnKey)) rows.push(statusRow(`loading:${columnKey}`, 4, "Loading...", "status"));
    if (input.errors[columnKey]) rows.push(statusRow(`error:${columnKey}`, 4, input.errors[columnKey], "error"));
    for (const column of input.columns[columnKey] ?? []) {
      rows.push({
        id: `${objectId}:${column.name}`,
        depth: 4,
        label: `${column.name} (${column.dataType}, ${column.nullable ? "null" : "not null"})`,
        icon: column.primaryKey ? "primaryKey" : "column",
        canExpand: false,
        open: false,
        kind: { type: "column" },
      });
    }
  }
}

function ignoreDoubleClick() {}

function statusRow(id: string, depth: number, label: string, tone: "status" | "error"): TreeItem {
  return { id, depth, label, icon: "none", canExpand: false, open: false, tone, kind: { type: "status" } };
}

function TreeRow(props: {
  item: TreeItem;
  selected: boolean;
  onClick: () => void;
  onDoubleClick?: () => void;
  onContextMenu?: (event: MouseEvent) => void;
}) {
  const lastClick = useRef(0);
  const item = props.item;
  return (
    <div
      className={`tree-row${item.open ? " open" : ""}${props.selected ? " selected" : ""}${item.tone ? ` ${item.tone}` : ""}`}
      style={{ paddingLeft: 6 + item.depth * 16 }}
      title={item.label}
      onClick={() => {
        const now = performance.now();
        if (props.onDoubleClick && now - lastClick.current < 280) {
          lastClick.current = 0;
          return;
        }
        lastClick.current = now;
        props.onClick();
      }}
      onDoubleClick={props.onDoubleClick}
      onMouseDown={(event) => {
        // Tauri/WebKit on Linux may suppress the DOM contextmenu event; open on right button instead.
        if (event.button === 2 && props.onContextMenu) {
          event.preventDefault();
          event.stopPropagation();
          props.onContextMenu(event);
        }
      }}
      onContextMenu={(event) => {
        if (!props.onContextMenu) return;
        event.preventDefault();
        event.stopPropagation();
        props.onContextMenu(event);
      }}
    >
      <span className="twist">{item.canExpand ? <i /> : null}</span>
      {item.kind.type === "server" ? (
        item.kind.connection.engine === "mssql" ? <SqlServerLogo /> :
        item.kind.connection.engine === "postgres" ? <PostgreSqlLogo /> :
        item.kind.connection.engine === "mysql" ? <MySqlLogo /> :
        <ServerIcon />
      ) : ICONS[item.icon]}
      {item.kind.type === "server" && <small className="environment-tag" data-environment={item.kind.connection.environment}>
        {item.kind.connection.environment || "Unspecified"}{item.kind.connection.readOnly && " / RO"}{item.kind.connection.offline && " / Offline"}
      </small>}
      <span className="tree-label" title={item.label}>{item.label}</span>
    </div>
  );
}

function engineLabel(engine: EngineKind): string {
  if (engine === "mssql") return "SQL Server";
  if (engine === "postgres") return "PostgreSQL";
  return "MySQL";
}
