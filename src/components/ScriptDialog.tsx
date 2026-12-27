import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { generateScript, listObjects } from "../api";
import { errorText, type DbObject, type EngineKind } from "../types";
import {
  DatabaseIcon,
  FolderIcon,
  FunctionIcon,

  ProcedureIcon,
  ScriptIcon,
  TableIcon,
  ViewIcon,
} from "./Icons";

export type ScriptGenerateOptions = {
  includeCreate: boolean;
  includeDependencies: boolean;
  includeForeignKeys: boolean;
  dropMode: string;
  extras: string[];
  includeData: boolean;
  includeDatabase: boolean;
  includeSchemas: boolean;
  includeTables: boolean;
  includeViews: boolean;
  includeProcedures: boolean;
  includeFunctions: boolean;
  selected: Array<{ schema: string; name: string; kind: string }> | null;
};

export type ScriptPreset = "schema" | "backup" | "custom" | "create" | "insert" | "both";

type Props = {
  connectionId: string;
  database: string;
  engine: EngineKind;
  object: DbObject | null;
  selection?: DbObject[];
  preset: ScriptPreset;
  onCancel: () => void;
  server: string;
  onOpen: (sql: string, name: string) => void;
  onSave: (name: string, sql: string) => Promise<"saved" | "cancelled">;
};

type SelectedRef = { schema: string; name: string; kind: string };

function defaults(preset: ScriptPreset, object: DbObject | null): ScriptGenerateOptions {
  const backup = preset === "backup";
  const fromObject = object != null;
  return {
    includeDependencies: false,
    includeForeignKeys: true,
    dropMode: "",
    extras: [],
    includeCreate: preset !== "insert",
    includeData: backup || preset === "insert" || preset === "both",
    // Always offer recreate-on-empty-server statements by default.
    includeDatabase: !fromObject,
    includeSchemas: !fromObject,
    includeTables: !fromObject || object?.kind === "table",
    includeViews: !fromObject || object?.kind === "view",
    includeProcedures: !fromObject || object?.kind === "procedure",
    includeFunctions: !fromObject || object?.kind === "function",
    selected: fromObject
      ? [{ schema: object.schema, name: object.name, kind: object.kind }]
      : null,
  };
}

export function ScriptDialog({
  connectionId,
  database,
  engine,
  object,
  selection,
  preset,
  onCancel,
  server, onOpen, onSave,
}: Props) {
  const steps = ["Database", "Objects", "Script type", "Dependencies", "Preview", "Destination"];
  const [step, setStep] = useState(0);
  const [preview, setPreview] = useState<{ sql: string; warnings: string[] } | null>(null);
  const [search, setSearch] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const generation = useRef(0);
  const [options, setOptions] = useState(() => defaults(preset, object));
  const [objects, setObjects] = useState<DbObject[]>([]);
  const [filter, setFilter] = useState("");
  const [schemaFilter, setSchemaFilter] = useState<Set<string> | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const supportsSchemas = engine !== "mysql";

  useEffect(() => {
    let cancel = false;
    setLoading(true);
    listObjects(connectionId, database)
      .then((items) => {
        if (cancel) return;
        setObjects(items);
        setOptions((current) => {
          if (selection) return { ...current, includeDatabase: false, includeSchemas: false,
            selected: selection.map(({ schema, name, kind }) => ({ schema, name, kind })) };
          if (object) {
            return {
              ...current,
              selected: [{ schema: object.schema, name: object.name, kind: object.kind }],
            };
          }
          return {
            ...current,
            selected: items.map((item) => ({
              schema: item.schema,
              name: item.name,
              kind: item.kind,
            })),
          };
        });
        if (supportsSchemas) {
          const schemas = uniqueSchemas(items);
          setSchemaFilter(new Set(schemas));
        } else {
          setSchemaFilter(null);
        }
      })
      .catch((reason) => {
        if (!cancel) setError(errorText(reason));
      })
      .finally(() => {
        if (!cancel) setLoading(false);
      });
    return () => {
      cancel = true;
    };
  }, [connectionId, database, object, selection, supportsSchemas]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!busy) onCancel();
      else if (step === 3) stopPreview();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel, step]);

  const schemas = useMemo(() => uniqueSchemas(objects), [objects]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return objects.filter((item) => {
      if (supportsSchemas && schemaFilter && !schemaFilter.has(schemaKey(item.schema))) return false;
      if (item.kind === "table" && !options.includeTables) return false;
      if (item.kind === "view" && !options.includeViews) return false;
      if (item.kind === "procedure" && !options.includeProcedures) return false;
      if (item.kind === "function" && !options.includeFunctions) return false;
      if (!needle) return true;
      return `${item.schema}.${item.name} ${item.kind}`.toLowerCase().includes(needle);
    });
  }, [objects, options, filter, schemaFilter, supportsSchemas]);

  const groups = useMemo(() => groupVisible(visible), [visible]);
  const kindCounts = useMemo(() => countKinds(objects), [objects]);

  const selectedKeys = useMemo(() => {
    return new Set((options.selected ?? []).map((item) => keyOf(item.schema, item.name, item.kind)));
  }, [options.selected]);

  function patch(partial: Partial<ScriptGenerateOptions>) {
    setOptions((current) => ({ ...current, ...partial }));
  }

  function toggleObject(item: DbObject, checked: boolean) {
    setOptions((current) => {
      const existing = current.selected ?? [];
      const id = keyOf(item.schema, item.name, item.kind);
      const next = checked
        ? [
            ...existing.filter((entry) => keyOf(entry.schema, entry.name, entry.kind) !== id),
            { schema: item.schema, name: item.name, kind: item.kind },
          ]
        : existing.filter((entry) => keyOf(entry.schema, entry.name, entry.kind) !== id);
      return { ...current, selected: next };
    });
  }

  function selectItems(items: DbObject[], checked: boolean) {
    setOptions((current) => {
      const existing = current.selected ?? [];
      const touch = new Set(items.map((item) => keyOf(item.schema, item.name, item.kind)));
      const kept = existing.filter((item) => !touch.has(keyOf(item.schema, item.name, item.kind)));
      const added = checked
        ? items.map((item) => ({ schema: item.schema, name: item.name, kind: item.kind }))
        : [];
      return { ...current, selected: [...kept, ...added] };
    });
  }

  function toggleSchemaFilter(schema: string, checked: boolean) {
    setSchemaFilter((current) => {
      const next = new Set(current ?? schemas);
      if (checked) next.add(schemaKey(schema));
      else next.delete(schemaKey(schema));
      return next;
    });
    const items = objects.filter((item) => schemaKey(item.schema) === schemaKey(schema));
    selectItems(items, checked);
  }

  function selectAllSchemas(checked: boolean) {
    setSchemaFilter(checked ? new Set(schemas) : new Set());
    if (!checked) patch({ selected: [] });
    else selectItems(objects, true);
  }

  function stopPreview() {
    generation.current++;
    setBusy(false);
    setError("Preview cancelled. The server request may still finish; its result will be discarded.");
  }

  async function next() {
    setError("");
    if (step !== 3 || preview) { setStep(step + 1); return; }
    const id = ++generation.current;
    setBusy(true);
    try {
      const result = await generateScript(connectionId, database, "", database, "database", options.includeCreate, options.includeData, {
        ...options, selected: options.includeCreate ? scripted : scripted.filter(o => o.kind === "table"),
        extras: options.includeCreate && !moduleMode && options.dropMode !== "drop" ? options.extras : [],
        includeDependencies: !options.dropMode && options.includeDependencies,
        includeDatabase: !options.dropMode && options.includeCreate && options.includeDatabase,
        includeSchemas: !options.dropMode && options.includeCreate && supportsSchemas && options.includeSchemas,
      });
      if (id !== generation.current) return;
      if (!result.sql.trim()) throw new Error(result.warnings.join(" ") || "No SQL generated.");
      setPreview(result);
      setStep(4);
    } catch (reason) {
      if (id === generation.current) setError(errorText(reason));
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }

  async function output(destination: "file" | "clipboard" | "tab") {
    if (!preview || busy) return;
    const name = (scripted.length === 1 ? scripted[0].name : database) + ".sql";
    setBusy(true);
    setError("");
    try {
      if (destination === "tab") return onOpen(preview.sql, name);
      if (destination === "clipboard") await navigator.clipboard.writeText(preview.sql);
      else if (await onSave(name, preview.sql) === "cancelled") {
        setError("Save cancelled. Preview retained.");
        return;
      }
      onCancel();
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }

  function findNext() {
    const field = area.current;
    if (!field || !search) return;
    const sql = field.value.toLowerCase(), needle = search.toLowerCase();
    let at = sql.indexOf(needle, field.selectionEnd);
    if (at < 0) at = sql.indexOf(needle);
    setError(at < 0 ? "No match." : "");
    if (at < 0) return;
    field.focus();
    field.setSelectionRange(at, at + search.length);
    field.scrollTop = Math.max(0, (sql.slice(0, at).split("\n").length - 2) * 20);
  }

  useEffect(() => { setPreview(null); }, [options, schemaFilter]);

  const title = object
    ? `${object.schema ? `${object.schema}.` : ""}${object.name}`
    : database;
  const scripted = useMemo(
    () => filterSelected(options.selected ?? [], objects, options, schemaFilter, supportsSchemas),
    [objects, options, schemaFilter, supportsSchemas],
  );

  const moduleMode = options.dropMode === "alter" || options.dropMode === "upsert";
  const canAlter = engine === "mssql" && scripted.every(o => ["view", "function", "procedure"].includes(o.kind));
  const canDrop = scripted.every(o => o.kind === "table" || o.kind === "view");

  function toggleCollapsed(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className="overlay front" onMouseDown={busy ? undefined : onCancel}>
      <div role="dialog" aria-modal="true" aria-label="Generate Script" className="dialog script-dialog" onMouseDown={(event) => event.stopPropagation()}>
        <div className="dialog-title">
          <ScriptIcon size={16} />
          <span>Generate Script</span>
          <span className="script-title-target">{title}</span>
        </div>
        <div className="script-toolbar" aria-live="polite">
          <strong>{step + 1}/6 · {steps[step]}</strong> {server} / {database} · {engine}
        </div>
        {step === 0 && <div className="dialog-body">
          <h3>Source database: {database}</h3>
          <p>Server: {server} ({engine}). To change the source, cancel and start again from the desired database.</p>
          {loading ? "Loading objects…" : objects.length + " objects available"}
        </div>}
        {step === 1 && <>
        {selection && <details style={{ maxHeight: 110, overflow: "auto" }} open>
          <summary>{scripted.length} selected objects</summary>
          {scripted.map(item => <div key={keyOf(item.schema, item.name, item.kind)}>{item.kind}: {item.schema}.{item.name}</div>)}
        </details>}
        <div className="script-toolbar">
          <span className="script-tool-gap" />
          <Toggle icon={<TableIcon />} label="Tables" count={kindCounts.table} checked={options.includeTables} disabled={busy} onChange={(checked) => patch({ includeTables: checked })} />
          <Toggle icon={<ViewIcon />} label="Views" count={kindCounts.view} checked={options.includeViews} disabled={busy} onChange={(checked) => patch({ includeViews: checked })} />
          <Toggle icon={<ProcedureIcon />} label="Procedures" count={kindCounts.procedure} checked={options.includeProcedures} disabled={busy} onChange={(checked) => patch({ includeProcedures: checked })} />
          <Toggle icon={<FunctionIcon />} label="Functions" count={kindCounts.function} checked={options.includeFunctions} disabled={busy} onChange={(checked) => patch({ includeFunctions: checked })} />
        </div>
        <div className="dialog-body script-body">
          <div className="script-pickers">
            {supportsSchemas ? (
              <div className="script-pane">
                <div className="script-pane-caption">
                  <span>Schemas</span>
                  <span className="spacer" />
                  <button type="button" disabled={busy || loading} onClick={() => selectAllSchemas(true)}>All</button>
                  <button type="button" disabled={busy || loading} onClick={() => selectAllSchemas(false)}>None</button>
                </div>
                <div className="script-tree">
                  {loading ? <div className="tree-muted">Loading...</div> : null}
                  {!loading && schemas.length === 0 ? <div className="tree-muted">No schemas.</div> : null}
                  {schemas.map((schema) => {
                    const active = schemaFilter?.has(schemaKey(schema)) ?? true;
                    const inSchema = objects.filter((item) => schemaKey(item.schema) === schemaKey(schema));
                    const selectedInSchema = inSchema.filter((item) =>
                      selectedKeys.has(keyOf(item.schema, item.name, item.kind)),
                    ).length;
                    return (
                      <ScriptRow
                        key={schema || "(default)"}
                        checked={active}
                        disabled={busy}
                        depth={0}
                        icon={<FolderIcon />}
                        label={schema || "(default)"}
                        meta={`${selectedInSchema}/${inSchema.length}`}
                        onCheck={(checked) => toggleSchemaFilter(schema, checked)}
                      />
                    );
                  })}
                </div>
              </div>
            ) : null}
            <div className="script-pane">
              <div className="script-pane-caption">
                <span>Objects</span>
                <input
                  value={filter}
                  disabled={busy || loading}
                  placeholder="Filter by name"
                  aria-label="Filter objects"
                  onChange={(event) => setFilter(event.target.value)}
                />
                <button type="button" disabled={busy || loading} onClick={() => selectItems(visible, true)}>All</button>
                <button type="button" disabled={busy || loading} onClick={() => selectItems(visible, false)}>None</button>
              </div>
              <div className="script-tree">
                {loading ? <div className="tree-muted">Loading objects...</div> : null}
                {!loading && visible.length === 0 ? <div className="tree-muted">No objects match this filter.</div> : null}
                {groups.map((schema) => (
                  <div key={schema.key}>
                    {groups.length > 1 ? (
                      <SchemaFolder
                        schema={schema}
                        selectedKeys={selectedKeys}
                        busy={busy}
                        open={!collapsed.has(schema.key)}
                        onToggle={() => toggleCollapsed(schema.key)}
                        onCheck={(checked) => selectItems(schema.kinds.flatMap((group) => group.items), checked)}
                      />
                    ) : null}
                    {collapsed.has(schema.key) ? null : schema.kinds.map((group) => {
                      const groupId = `${schema.key}:${group.kind}`;
                      const allSelected = group.items.every((item) => selectedKeys.has(keyOf(item.schema, item.name, item.kind)));
                      const someSelected = group.items.some((item) => selectedKeys.has(keyOf(item.schema, item.name, item.kind)));
                      const open = !collapsed.has(groupId);
                      const depth = groups.length > 1 ? 1 : 0;
                      return (
                        <div key={groupId}>
                          <ScriptRow
                            checked={allSelected}
                            indeterminate={!allSelected && someSelected}
                            disabled={busy}
                            depth={depth}
                            open={open}
                            icon={kindIcon(group.kind)}
                            label={group.label}
                            meta={String(group.items.length)}
                            onToggle={() => toggleCollapsed(groupId)}
                            onCheck={(checked) => selectItems(group.items, checked)}
                          />
                          {open
                            ? group.items.map((item) => {
                                const key = keyOf(item.schema, item.name, item.kind);
                                return (
                                  <ScriptRow
                                    key={key}
                                    checked={selectedKeys.has(key)}
                                    disabled={busy}
                                    depth={depth + 1}
                                    icon={kindIcon(item.kind)}
                                    label={item.name}
                                    onCheck={(checked) => toggleObject(item, checked)}
                                  />
                                );
                              })
                            : null}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
        </>}
        {step === 2 && <div className="dialog-body">
          <label>Operation <select value={options.dropMode} onChange={e => patch({ dropMode: e.target.value, includeCreate: true, includeData: false })}>
            <option value="">CREATE</option>
            <option value="alter" disabled={!canAlter}>ALTER</option>
            <option value="upsert" disabled={!canAlter}>CREATE OR ALTER</option>
            <option value="drop" disabled={!canDrop}>DROP</option>
            <option value="recreate" disabled={!canDrop}>DROP AND CREATE</option>
          </select></label>
          {!canDrop && <p>DROP is available only for tables and views. Routine signatures are not available.</p>}
          {!canAlter && <p>ALTER modes require SQL Server views, procedures or functions only.</p>}
          {options.dropMode && !moduleMode && <p role="alert">Destructive SQL. Only explicitly selected objects will be dropped. Nothing runs automatically.</p>}
          <label>Script contents <select disabled={moduleMode || options.dropMode === "drop"} value={options.includeCreate ? options.includeData ? "both" : "schema" : "data"}
            onChange={e => patch({ includeCreate: e.target.value !== "data", includeData: e.target.value !== "schema" })}>
            <option value="schema">Schema only</option><option value="data" disabled={!!options.dropMode}>Data only</option><option value="both">Schema and data</option>
          </select></label>
          {options.includeData && !scripted.some(o => o.kind === "table") && <p>Select at least one table for data.</p>}
          {options.dropMode !== "drop" && <p>Data uses INSERT for tables only. CREATE OR ALTER requires SQL Server 2016 SP1 or later.</p>}
        </div>}
        {step === 3 && <div className="dialog-body">
          {options.includeCreate && !options.dropMode && <div className="script-toolbar">
          <Toggle icon={<DatabaseIcon />} label="Database" checked={options.includeDatabase} disabled={busy} onChange={(checked) => patch({ includeDatabase: checked })} />
          {supportsSchemas ? (
            <Toggle icon={<FolderIcon />} label="Schemas" checked={options.includeSchemas} disabled={busy} onChange={(checked) => patch({ includeSchemas: checked })} />
          ) : null}

          </div>}
          {!options.includeCreate && <p>Data only: the destination tables must already exist.</p>}
          {!options.dropMode && <label><input type="checkbox" disabled={busy} checked={options.includeDependencies} onChange={e => patch({ includeDependencies: e.target.checked })} /> Include dependencies (referenced tables)</label>}
          {options.includeCreate && options.dropMode !== "drop" && <label><input type="checkbox" disabled={busy || engine === "mysql"} checked={engine === "mysql" || options.includeForeignKeys} onChange={e => patch({ includeForeignKeys: e.target.checked })} /> Foreign keys {engine === "mysql" ? "(included in MySQL table definitions)" : ""}</label>}
          {options.includeCreate && !moduleMode && options.dropMode !== "drop" && (engine === "mssql" ? <>
            {["Indexes", "Permissions", "Extended Properties"].map(name => <label key={name}>
              <input type="checkbox" disabled={busy} checked={options.extras.includes(name)}
                onChange={e => patch({ extras: e.target.checked ? [...options.extras, name] : options.extras.filter(x => x !== name) })} /> {name}
            </label>)}
            <p>Rowstore indexes, explicit object permissions and text properties only. Destination principals must exist.</p>
          </> : <p>Separate indexes, permissions and extended properties are supported only for SQL Server.</p>)}
          {busy && <p role="status">Generating preview for {scripted.length} objects… <progress /></p>}
        </div>}
        {preview && step >= 4 && <>
          {preview.warnings.map((w, i) => <div role="alert" className="dialog-error" key={i}>{w}</div>)}
          {step === 4 ? <>
            <div className="script-toolbar"><input aria-label="Find SQL" placeholder="Find SQL" value={search} onChange={e => setSearch(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") findNext(); }} /><button onClick={findNext}>Find next</button></div>
            <textarea aria-label="SQL preview" ref={area} readOnly wrap="off" style={{ flex: 1, minHeight: 120, fontFamily: "var(--mono)", lineHeight: "20px" }} value={preview.sql} />
          </> : <div className="dialog-body">
            <p>Export the preview without executing SQL.</p>
            <button disabled={busy} onClick={() => void output("tab")}>New query tab</button>
            <button disabled={busy} onClick={() => void output("clipboard")}>Copy SQL</button>
            <button disabled={busy} onClick={() => void output("file")}>Save SQL file</button>
          </div>}
        </>}
        {error ? <div className="dialog-error">{error}</div> : null}
        <div className="dialog-actions">
          <span className="script-count">{scriptSummary(scripted.length, options, supportsSchemas)}</span>
          <span className="spacer" />
          {step > 0 && <button disabled={busy} onClick={() => { setStep(step - 1); setError(""); }}>Back</button>}
          {busy && step === 3 && <button onClick={stopPreview}>Stop preview</button>}
          {step < 5 && <button autoFocus className="default" disabled={busy || loading || (step === 0 ? !objects.length : !scripted.length)
            || (step >= 2 && !!options.dropMode && !(moduleMode ? canAlter : canDrop))
            || (step >= 2 && options.includeData && !scripted.some(o => o.kind === "table"))} onClick={() => void next()}>
            {step === 3 ? "Preview SQL" : "Next"}
          </button>}
          <button type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function Toggle(props: {
  icon: ReactNode;
  label: string;
  count?: number;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={`script-toggle${props.checked ? " on" : ""}`} title={props.label}>
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      {props.icon}
      <span>{props.label}</span>
      {props.count != null ? <em>{props.count}</em> : null}
    </label>
  );
}

function ScriptRow(props: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  depth: number;
  open?: boolean;
  icon: ReactNode;
  label: string;
  meta?: string;
  onToggle?: () => void;
  onCheck: (checked: boolean) => void;
}) {
  const expandable = props.onToggle != null;
  return (
    <div
      className={`tree-row script-row${props.open ? " open" : ""}`}
      style={{ paddingLeft: 4 + props.depth * 16 }}
    >
      <span className="twist" onClick={expandable ? props.onToggle : undefined}>
        {expandable ? <i /> : null}
      </span>
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        ref={(node) => {
          if (node) node.indeterminate = Boolean(props.indeterminate);
        }}
        onChange={(event) => props.onCheck(event.target.checked)}
      />
      {props.icon}
      <span className="tree-label" onClick={expandable ? props.onToggle : () => props.onCheck(!props.checked)}>
        {props.label}
      </span>
      {props.meta ? <span className="script-meta">{props.meta}</span> : null}
    </div>
  );
}

function SchemaFolder(props: {
  schema: { key: string; label: string; kinds: Array<{ items: DbObject[] }> };
  selectedKeys: Set<string>;
  busy: boolean;
  open: boolean;
  onToggle: () => void;
  onCheck: (checked: boolean) => void;
}) {
  const items = props.schema.kinds.flatMap((group) => group.items);
  const selected = items.filter((item) => props.selectedKeys.has(keyOf(item.schema, item.name, item.kind))).length;
  return (
    <ScriptRow
      checked={items.length > 0 && selected === items.length}
      indeterminate={selected > 0 && selected < items.length}
      disabled={props.busy}
      depth={0}
      open={props.open}
      icon={<FolderIcon />}
      label={props.schema.label}
      meta={String(items.length)}
      onToggle={props.onToggle}
      onCheck={props.onCheck}
    />
  );
}

function kindIcon(kind: string) {
  if (kind === "view") return <ViewIcon />;
  if (kind === "procedure") return <ProcedureIcon />;
  if (kind === "function") return <FunctionIcon />;
  return <TableIcon />;
}

function countKinds(objects: DbObject[]) {
  const counts = { table: 0, view: 0, procedure: 0, function: 0 };
  for (const item of objects) {
    if (item.kind === "table" || item.kind === "view" || item.kind === "procedure" || item.kind === "function") {
      counts[item.kind] += 1;
    }
  }
  return counts;
}

function groupVisible(items: DbObject[]) {
  const order = ["table", "view", "procedure", "function"];
  const labels: Record<string, string> = {
    table: "Tables",
    view: "Views",
    procedure: "Procedures",
    function: "Functions",
  };
  const schemas = new Map<string, { label: string; kinds: Map<string, DbObject[]> }>();
  for (const item of items) {
    const key = schemaKey(item.schema) || "(default)";
    let schema = schemas.get(key);
    if (!schema) {
      schema = { label: item.schema || "(default)", kinds: new Map() };
      schemas.set(key, schema);
    }
    const list = schema.kinds.get(item.kind) ?? [];
    list.push(item);
    schema.kinds.set(item.kind, list);
  }
  return [...schemas.entries()].map(([key, schema]) => ({
    key,
    label: schema.label,
    kinds: order
      .filter((kind) => schema.kinds.has(kind))
      .map((kind) => ({
        kind,
        label: labels[kind] ?? kind,
        items: (schema.kinds.get(kind) ?? []).slice().sort((left, right) => left.name.localeCompare(right.name)),
      })),
  }));
}

function scriptSummary(count: number, options: ScriptGenerateOptions, supportsSchemas: boolean) {
  const parts = [
    !options.dropMode && options.includeCreate && options.includeDatabase ? "database" : "",
    !options.dropMode && options.includeCreate && supportsSchemas && options.includeSchemas ? "schemas" : "",
    options.dropMode === "alter" ? "ALTER" : options.dropMode === "upsert" ? "CREATE OR ALTER" : options.dropMode === "drop" ? "DROP" : options.dropMode === "recreate" ? "DROP AND CREATE" : options.includeCreate ? "structure" : "",
    options.includeData ? "data" : "",
  ].filter(Boolean);
  const objects = count === 1 ? "1 object" : `${count} objects`;
  return parts.length ? `${objects} · ${parts.join(", ")}` : `${objects} · choose what to include`;
}

function keyOf(schema: string, name: string, kind: string) {
  return `${kind}:${schema}.${name}`.toLowerCase();
}

function schemaKey(schema: string) {
  return schema.trim().toLowerCase();
}

function uniqueSchemas(objects: DbObject[]) {
  const values = [...new Set(objects.map((item) => item.schema))];
  values.sort((left, right) => left.localeCompare(right));
  return values;
}

function filterSelected(
  selected: SelectedRef[],
  objects: DbObject[],
  options: ScriptGenerateOptions,
  schemaFilter: Set<string> | null,
  supportsSchemas: boolean,
): SelectedRef[] {
  const allowed = new Set(
    objects
      .filter((item) => {
        if (supportsSchemas && schemaFilter && !schemaFilter.has(schemaKey(item.schema))) return false;
        if (item.kind === "table" && !options.includeTables) return false;
        if (item.kind === "view" && !options.includeViews) return false;
        if (item.kind === "procedure" && !options.includeProcedures) return false;
        if (item.kind === "function" && !options.includeFunctions) return false;
        return true;
      })
      .map((item) => keyOf(item.schema, item.name, item.kind)),
  );
  return selected.filter((item) => allowed.has(keyOf(item.schema, item.name, item.kind)));
}
