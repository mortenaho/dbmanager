import { useEffect, useMemo, useState, type ReactNode } from "react";
import { listObjects } from "../api";
import { errorText, type DbObject, type EngineKind } from "../types";
import {
  DatabaseIcon,
  FolderIcon,
  FunctionIcon,
  InsertIcon,
  ProcedureIcon,
  ScriptIcon,
  TableIcon,
  ViewIcon,
} from "./Icons";

export type ScriptGenerateOptions = {
  includeCreate: boolean;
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
  onGenerate: (options: ScriptGenerateOptions) => Promise<void>;
};

type SelectedRef = { schema: string; name: string; kind: string };

function defaults(preset: ScriptPreset, object: DbObject | null): ScriptGenerateOptions {
  const backup = preset === "backup";
  const fromObject = object != null;
  return {
    includeCreate: preset !== "insert",
    includeData: backup || preset === "insert" || preset === "both",
    // Always offer recreate-on-empty-server statements by default.
    includeDatabase: true,
    includeSchemas: true,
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
  onGenerate,
}: Props) {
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
      if (event.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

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

  async function submit() {
    const hasDatabase = options.includeDatabase;
    const hasSchemas = supportsSchemas && options.includeSchemas;
    const selected = filterSelected(options.selected ?? [], objects, options, schemaFilter, supportsSchemas);
    if (!options.includeCreate && !options.includeData && !hasDatabase && !hasSchemas) {
      setError("Choose at least one script option.");
      return;
    }
    if (selected.length === 0 && !hasDatabase && !hasSchemas) {
      setError("Select at least one object or schema option.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onGenerate({
        ...options,
        includeDatabase: options.includeDatabase,
        includeSchemas: supportsSchemas && options.includeSchemas,
        selected,
      });
    } catch (reason) {
      setError(errorText(reason));
      setBusy(false);
    }
  }

  const title = object
    ? `${object.schema ? `${object.schema}.` : ""}${object.name}`
    : database;
  const scripted = useMemo(
    () => filterSelected(options.selected ?? [], objects, options, schemaFilter, supportsSchemas),
    [objects, options, schemaFilter, supportsSchemas],
  );

  function toggleCollapsed(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className="overlay front" onMouseDown={onCancel}>
      <div className="dialog script-dialog" onMouseDown={(event) => event.stopPropagation()}>
        <div className="dialog-title">
          <ScriptIcon size={16} />
          <span>Generate Script</span>
          <span className="script-title-target">{title}</span>
        </div>
        {selection && <details style={{ maxHeight: 110, overflow: "auto" }} open>
          <summary>{scripted.length} selected objects</summary>
          {scripted.map(item => <div key={keyOf(item.schema, item.name, item.kind)}>{item.kind}: {item.schema}.{item.name}</div>)}
        </details>}
        <div className="script-toolbar">
          <Toggle icon={<DatabaseIcon />} label="Database" checked={options.includeDatabase} disabled={busy} onChange={(checked) => patch({ includeDatabase: checked })} />
          <Toggle icon={<ScriptIcon />} label="Structure" checked={options.includeCreate} disabled={busy} onChange={(checked) => patch({ includeCreate: checked })} />
          <Toggle icon={<InsertIcon />} label="Data" checked={options.includeData} disabled={busy} onChange={(checked) => patch({ includeData: checked })} />
          {supportsSchemas ? (
            <Toggle icon={<FolderIcon />} label="Schemas" checked={options.includeSchemas} disabled={busy} onChange={(checked) => patch({ includeSchemas: checked })} />
          ) : null}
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
        {error ? <div className="dialog-error">{error}</div> : null}
        <div className="dialog-actions">
          <span className="script-count">{scriptSummary(scripted.length, options, supportsSchemas)}</span>
          <span className="spacer" />
          <button type="button" className="default" disabled={busy || loading} onClick={() => void submit()}>
            {busy ? "Generating..." : "Generate"}
          </button>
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
    options.includeDatabase ? "database" : "",
    supportsSchemas && options.includeSchemas ? "schemas" : "",
    options.includeCreate ? "structure" : "",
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
