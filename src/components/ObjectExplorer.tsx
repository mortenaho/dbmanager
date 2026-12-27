import { useRowHeight } from "../theme";
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ExplorerResults } from "./ExplorerResults";
import { pinKey, profileKey, qualified, readPins, sameObject, type Location } from "../sql/explorer";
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
  current: { connectionId: string; database: string } | null;
  onInsert: (source: Location, x: number, y: number) => void;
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
  current, onInsert,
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
  const TREE_ROW = useRowHeight();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState("");
  const [pins, setPins] = useState(readPins);
  const [dependency, setDependency] = useState<Location | null>(null);
  const [notice, setNotice] = useState("");
  const versions = useRef(new Map<string, number>());
  const revealId = useRef("");
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => setPins(readPins()), [reloadKey]);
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

  async function request<T>(key: string, fetch: () => Promise<T>, apply: (data: T) => void) {
    const version = (versions.current.get(key) || 0) + 1;
    versions.current.set(key, version);
    loadingRef.current = new Set(loadingRef.current).add(key);
    setLoading(loadingRef.current);
    setErrors(old => ({ ...old, [key]: "" }));
    try {
      const data = await fetch();
      if (versions.current.get(key) === version) apply(data);
    } catch (reason) {
      if (versions.current.get(key) === version) setErrors(old => ({ ...old, [key]: errorText(reason) }));
    } finally {
      if (versions.current.get(key) === version) {
        loadingRef.current = new Set(loadingRef.current);
        loadingRef.current.delete(key);
        setLoading(loadingRef.current);
      }
    }
  }

  function loadObjects(connection: Connection, database: string, force = false, folder?: string) {
    const key = connection.id + ":" + database;
    if (!force && (objectsRef.current[key] || loadingRef.current.has(key))) return;
    const branch = folder ? folderKey(key, folder) : key;
    const generation = versions.current.get(key);
    const kinds = ["table", "view", "procedure", "function"];
    const revisions = new Map(kinds.map(kind => [kind, versions.current.get(folderKey(key, kind))]));
    return request(branch, () => listObjects(connection.id, database), data => {
      if (folder && generation !== versions.current.get(key)) return;
      const fetchedAt = new Date().toLocaleString();
      // A newer refresh of one folder wins over an older database-wide response.
      const replace = (kind: string) => folder ? kind === folder :
        revisions.get(kind) === versions.current.get(folderKey(key, kind));
      const fresh = data.filter(o => replace(o.kind)).map(o => ({ ...o, fetchedAt }));
      const previous = objectsRef.current[key] || [];
      const next = previous.filter(o => !replace(o.kind)).concat(fresh);
      objectsRef.current = { ...objectsRef.current, [key]: next };
      setObjects(objectsRef.current);
      for (const object of previous) {
        const id = objectId(key, object);
        if (selectedRef.current !== id && !selectedRef.current.startsWith(id + ":")) continue;
        if (!next.some(o => sameObject(o, object))) setSelected(folderKey(key, object.kind));
      }
      if (force) for (const object of fresh) {
        if (expandedRef.current.has(objectId(key, object))) loadColumns(connection, database, object, true);
      }
    });
  }

  async function loadSchemas(connection: Connection, database: string) {
    if (connection.engine === "mysql") return;
    const key = `schemas:${connection.id}:${database}`;
    return request(key, async () => {
      const result = await executeSql(connection.id, database, schemaCatalogSql(connection.engine), 10000);
      const failed = result.messages.find(message => message.level === "error");
      if (failed) throw new Error(failed.text);
      return (result.resultSets[0]?.rows ?? []).map(row => ({ name: row[0] ?? "", owner: row[1] ?? "" }));
    }, rows => {
      if (selectedRef.current.startsWith(key + ":") && !rows.some(s => selectedRef.current === key + ":" + s.name)) setSelected(key);
      setSchemas(old => ({ ...old, [connection.id + ":" + database]: rows }));
    });
  }

  useEffect(() => {
    if (reloadKey === 0) return;
    // Retain the last valid rows until each open branch has refreshed.
    objectsRef.current = Object.fromEntries(Object.entries(objectsRef.current).filter(([key]) =>
      expandedRef.current.has("db:" + key) || key === shownFolder.current?.connectionId + ":" + shownFolder.current?.database));
    setObjects(objectsRef.current);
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

  function loadColumns(connection: Connection, database: string, object: DbObject, force = false) {
    const key = objectId(connection.id + ":" + database, object);
    if (!force && (columns[key] || loadingRef.current.has(key))) return;
    return request(key, () => listColumns(connection.id, database, object.schema, object.name), rows => {
      setColumns(old => ({ ...old, [key]: rows }));
      if (selectedRef.current.startsWith(key + ":") && !rows.some(c => key + ":" + c.name === selectedRef.current)) setSelected(key);
    });
  }

  function openMenu(event: MouseEvent, items: MenuState["items"]) {
    event.preventDefault();
    event.stopPropagation();
    // Keep the menu inside the visible application window (including high-DPI Tauri windows).
    const x = Math.max(6, Math.min(event.clientX, window.innerWidth - 286));
    const y = Math.max(6, Math.min(event.clientY, window.innerHeight - Math.min(420, items.length * 30 + 8)));
    setMenu({ x, y, items });
  }

  const searching = Boolean(filter.trim() || dependency);
  const rows = useMemo(
    () =>
      buildTree({
        connections,
        expanded,
        objects,
        schemas,
        columns,
        loading,
        errors,
      }),
    [columns, connections, errors, expanded, loading, objects, schemas],
  );
  const treeRef = useRef<HTMLDivElement>(null);
  const [startIndex, setStartIndex] = useState(0);
  const [viewport, setViewport] = useState(480);

  useEffect(() => {
    if (!revealId.current || searching || !treeRef.current) return;
    const index = rows.findIndex(row => row.id === revealId.current);
    if (index < 0) return;
    treeRef.current.scrollTop = Math.max(0, index * TREE_ROW - viewport / 2);
    treeRef.current.focus();
    revealId.current = "";
  }, [rows, searching, viewport]);

  useEffect(() => {
    const node = treeRef.current;
    if (!node) return;
    const measure = () => setViewport(node.clientHeight || 480);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [connections.length]);

  const start = clampTreeStart(rows.length, startIndex, viewport, TREE_ROW);
  const visibleCount = Math.ceil(viewport / TREE_ROW) + TREE_OVERSCAN * 2;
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

  function reveal(location: Location, catalog?: DbObject[]) {
    const { connection, database, object, column } = location;
    const key = connection.id + ":" + database;
    const db = "db:" + key;
    const schema = object.kind === "schema";
    const folder = schema ? "schemas:" + key : folderKey(key, object.kind);
    const id = objectId(key, object);
    const path = ["server:" + connection.id, db];
    if (schema) {
      if (connection.engine !== "mysql") {
        path.push(folder);
        void loadSchemas(connection, database);
      }
    } else {
      path.push(folder);
      if (column) { path.push(id); loadColumns(connection, database, object); }
    }
    if (catalog) {
      const fetchedAt = new Date().toLocaleString();
      if (!objectsRef.current[key]) {
        objectsRef.current = { ...objectsRef.current, [key]: catalog.map(o => ({ ...o, fetchedAt })) };
        setObjects(objectsRef.current);
      } else if (!objectsRef.current[key].some(o => sameObject(o, object))) {
        void loadObjects(connection, database, true, object.kind);
      }
    } else void loadObjects(connection, database);
    revealId.current = schema ? connection.engine === "mysql" ? db : folder + ":" + object.name : column ? id + ":" + column : id;
    setSelected(revealId.current);
    setExpanded(old => new Set([...old, ...path]));
    onSelectContext(connection.id, database);
    onFilter("");
    setDependency(null);
  }

  function refresh(item?: TreeItem) {
    if (!item) return;
    const node = item.kind;
    if (node.type === "server") refreshConnection(node.connection.id);
    else if (node.type === "schemas" || node.type === "schema") void loadSchemas(node.connection, node.database);
    else if (node.type === "folder") void loadObjects(node.connection, node.database, true, node.folder);
    else if (node.type === "database") void loadObjects(node.connection, node.database, true);
    else if (node.type === "column" || node.type === "object") {
      if (node.type === "column" || item.open) loadColumns(node.connection, node.database, node.object, true);
      else void loadObjects(node.connection, node.database, true, node.object.kind);
    }
  }

  function onRowClick(item: TreeItem) {
    treeRef.current?.focus({ preventScroll: true });
    if (item.tone === "error") {
      const key = item.id.slice(6);
      refresh(rows.find(row => row.id === key || row.id === "db:" + key));
      return;
    }
    if ("database" in item.kind) onSelectContext(item.kind.connection.id, item.kind.database);
    setSelected(item.id);
    if (!item.canExpand) return;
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
        { label: "Refresh", icon: <RefreshIcon />, action: () => refresh(item) },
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
        { label: "Refresh", icon: <RefreshIcon />, action: () => refresh(item) },
      ]);
    } else if (item.kind.type === "object" || item.kind.type === "column") {
      const node = item.kind;
      const { connection, database, object } = node;
      const copy = (text: string) => void navigator.clipboard.writeText(text).catch(() => setNotice("Clipboard unavailable."));
      const items: MenuState["items"] = [
        { label: "Copy Name", icon: <ScriptIcon />, action: () => copy(node.type === "column" ? node.column! : object.name) },
        { label: "Copy Qualified Name", icon: <ScriptIcon />, action: () => copy(qualified(node)) },
      ];
      if (node.type === "object") {
        const profile = profileKey(connection);
        const index = pins.findIndex(p => p.profile === profile && p.database === database && sameObject(p, object));
        items.push({ label: index < 0 ? "Pin" : "Unpin", icon: <span>★</span>, action: () => {
          const next = index < 0 ? [...pins, {profile, database, schema:object.schema, name:object.name, kind:object.kind}] : pins.filter((_,i) => i !== index);
          try { localStorage.setItem(pinKey, JSON.stringify(next)); setPins(next); }
          catch { setNotice("Could not save pins."); }
        }}, { label: "View Dependencies", icon: <ViewIcon />, action: () => setDependency(node) },
        ...objectMenu(connection, database, node.folder, object, {
          onNewQuery, onSelectTop, onDesignTable, onRenameObject, onDropObject, onScriptRoutine, onGenerateScript,
        }));
      }
      openMenu(event, items);
    }
  }

  function refreshConnection(connectionId: string) {
    for (const connection of connectionsRef.current.filter(item => item.id === connectionId)) {
      for (const database of connection.databases) {
        if (expandedRef.current.has("db:" + connectionId + ":" + database)) void loadObjects(connection, database, true);
        if (expandedRef.current.has(`schemas:${connectionId}:${database}`)) void loadSchemas(connection, database);
      }
    }
    onRefresh(connectionId);
  }

  return (
    <aside className="explorer" style={{ width }} onKeyDown={event => {
      if (event.key === "Escape" && searching) { setDependency(null); onFilter(""); }
      if (!searching && event.target === treeRef.current && ["ArrowUp", "ArrowDown", "Enter", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        const index = rows.findIndex(row => row.id === selected);
        if (event.key === "Enter") {
          if (rows[index]) onRowClick(rows[index]);
          return;
        }
        const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 :
          Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
        if (rows[next]) {
          setSelected(rows[next].id);
          const tree = treeRef.current!;
          if (next * TREE_ROW < tree.scrollTop) tree.scrollTop = next * TREE_ROW;
          else if ((next + 1) * TREE_ROW > tree.scrollTop + tree.clientHeight) tree.scrollTop = (next + 1) * TREE_ROW - tree.clientHeight;
        }
        return;
      }
      if (event.key !== "F5" && event.key !== "F2") return;
      event.stopPropagation();
      event.preventDefault();
      if (searching) return;
      const row = rows.find(row => row.id === selected);
      if (event.key === "F5") refresh(row);
      else if (row?.kind.type === "object") {
        const {connection, database, folder, object} = row.kind;
        objectMenu(connection, database, folder, object, {
          onNewQuery, onSelectTop, onDesignTable, onRenameObject, onDropObject, onScriptRoutine, onGenerateScript,
        }).find(item => item.label === "Rename")?.action();
      }
    }}>
      <div className="explorer-caption">
        <span>Connections</span>
        <div className="explorer-tools">
          <button title="Connect" onClick={onConnect}>
            <PlugIcon />
          </button>
          <button
            title="Refresh"
            onClick={() => {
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
        type="search"
        placeholder="Search objects or column:…"
        title="table: · view: · sp: · function: · column: · schema:"
        value={filter}
        onChange={event => { setDependency(null); onFilter(event.target.value); }}
      />
      {notice && <button onClick={() => setNotice("")}>{notice} ×</button>}
      {searching ? <ExplorerResults connections={connections} current={current} filter={filter} dependency={dependency}
        close={() => { onFilter(""); setDependency(null); }} reveal={reveal} /> :
        pins.length > 0 && <details className="explorer-pins"><summary>Pinned ({pins.length})</summary>
          {pins.map((pin,i) => {
            const connection = connections.find(c => profileKey(c) === pin.profile);
            return <button key={i} disabled={!connection} onClick={() => connection && reveal({connection,database:pin.database,object:pin})}>
              {connection?.name || "Disconnected"} / {pin.database} / {pin.schema}.{pin.name} ({pin.kind})
            </button>;
          })}
        </details>}
      <div
        className="tree"
        tabIndex={0}
        hidden={searching}
        ref={treeRef}
        onScroll={(event) => {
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
                  onInsert={onInsert}
                  selected={selected === item.id}
                  onClick={() => onRowClick(item)}
                  onDoubleClick={
                    // Second click is swallowed so a double-click does not collapse the node or open a query.
                    item.kind.type === "database" || item.kind.type === "object" ? ignoreDoubleClick : undefined
                  }
                  onContextMenu={
                    item.kind.type === "column" || item.kind.type === "server" ||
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
        <div ref={menuRef} className="context-menu" role="menu" aria-label="Object actions" aria-orientation="vertical" style={{ left: menu.x, top: menu.y, maxHeight: "min(420px, 95vh)", overflowY: "auto" }} onMouseDown={(event) => event.stopPropagation()}>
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


const TREE_OVERSCAN = 10;

function clampTreeStart(rowCount: number, index: number, viewport: number, TREE_ROW: number): number {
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
  | ({ type: "column" } & Location)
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
    const serverOpen = input.expanded.has(serverId);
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
    for (const database of connection.databases) {
      const key = `${connection.id}:${database}`;
      const loaded = Object.prototype.hasOwnProperty.call(input.objects, key);
      const items = input.objects[key] ?? [];
      const dbId = `db:${connection.id}:${database}`;
      const dbOpen = input.expanded.has(dbId);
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
      pushFolder(rows, input, connection, database, key, "Tables", "tables", "table", items, loaded);
      pushFolder(rows, input, connection, database, key, "Views", "views", "view", items, loaded);
      pushFolder(rows, input, connection, database, key, "Stored Procedures", "procedures", "procedure", items, loaded);
      pushFolder(rows, input, connection, database, key, "Functions", "functions", "function", items, loaded);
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
  }
  return rows;
}

function objectId(key: string, object: DbObject) {
  return "obj:" + JSON.stringify([key, object.kind, object.schema, object.name]);
}

function folderKey(key: string, kind: string) {
  return kind + "s:" + key;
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
  loaded: boolean,
) {
  const listed = items.filter(object => object.kind === folder);
  const id = `${folderId}:${key}`;
  const open = input.expanded.has(id);
  rows.push({
    id,
    depth: 2,
    label: title + " (" + (loaded ? listed.length : "?") + ")" + (input.loading.has(id) ? " Loading…" : ""),
    icon: "folder",
    canExpand: true,
    open,
    kind: { type: "folder", connection, database, folder, title },
  });
  if (input.errors[id]) rows.push(statusRow("error:" + id, 3, input.errors[id], "error"));
  if (!open) return;
  for (const object of listed) {
    const columnKey = objectId(key, object);
    const routine = folder === "procedure" || folder === "function";
    const objectOpen = !routine && input.expanded.has(columnKey);
    const qualified = connection.engine === "mysql" ? object.name : `${object.schema}.${object.name}`;
    rows.push({
      id: columnKey,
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
        id: `${columnKey}:${column.name}`,
        depth: 4,
        label: `${column.name} (${column.dataType}, ${column.nullable ? "null" : "not null"})`,
        icon: column.primaryKey ? "primaryKey" : "column",
        canExpand: false,
        open: false,
        kind: { type: "column", connection, database, object, column: column.name },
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
  onInsert: Props["onInsert"];
  selected: boolean;
  onClick: () => void;
  onDoubleClick?: () => void;
  onContextMenu?: (event: MouseEvent) => void;
}) {
  const lastClick = useRef(0);
  const item = props.item;
  const node = item.kind;
  const tooltip = node.type === "object" && node.folder === "table"
    ? item.label + "\nRows: " + (node.object.rowCount == null ? "unknown" : "estimated " + node.object.rowCount.toLocaleString()) +
      "\nFetched: " + (node.object.fetchedAt || "unknown") : item.label;
  const dragged = useRef(false);
  return (
    <div
      className={`tree-row${item.open ? " open" : ""}${props.selected ? " selected" : ""}${item.tone ? ` ${item.tone}` : ""}`}
      data-loading={item.id.startsWith("loading:") || undefined} style={{ paddingLeft: 6 + item.depth * 16 }}
      title={tooltip}
      onPointerDown={event => {
        dragged.current = false;
        if (event.button !== 0 || (node.type !== "object" && node.type !== "column")) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const startX = event.clientX, startY = event.clientY;
        event.currentTarget.onpointermove = move => {
          if (Math.hypot(move.clientX - startX, move.clientY - startY) > 5) {
            dragged.current = true;
            (move.currentTarget as HTMLElement).style.cursor = "copy";
          }
        };
      }}
      onLostPointerCapture={event => {
        event.currentTarget.onpointermove = null;
        event.currentTarget.style.cursor = "";
      }}
      onPointerUp={event => {
        if (dragged.current && (node.type === "object" || node.type === "column"))
          props.onInsert(node, event.clientX, event.clientY);
      }}
      onClick={() => {
        if (dragged.current) return;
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
        {item.kind.connection.environment || "Unspecified"}{item.kind.connection.readOnly && " / RO"}{item.kind.connection.offline ? " / Offline" : " / Online"}
      </small>}
      <span className="tree-label" title={tooltip}>{item.tone === "error" ? "Retry · " : ""}{item.label}</span>
    </div>
  );
}

function engineLabel(engine: EngineKind): string {
  if (engine === "mssql") return "SQL Server";
  if (engine === "postgres") return "PostgreSQL";
  return "MySQL";
}
