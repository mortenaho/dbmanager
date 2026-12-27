import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { columnErrors, compatibleTypes, parsePastedColumns } from "../sql/designerInput";
import { SearchableSelect } from "./SearchableSelect";
import { reorderMysqlColumns } from "../sql/columnOrder";
import { executeSql, listColumns, listObjects } from "../api";
import {
  buildTableStatements,
  columnCommentSql,
  decimalType,
  defaultIndexKind,
  defaultPresets,
  engineTypes,
  formatColumnType,
  indexCatalogSql,
  indexKinds,
  integerType,
  identityCatalogSql,
  parseColumnType,
  parseComments,
  parseIndexes,
  parseRelations,
  primaryKeyLookupSql,
  relationActions,
  relationCatalogSql,
  renameTableSql,
  sizedType,
  uniqueIndexAllowed,
  type ColumnDraft,
  type IndexDraft,
  type RelationDraft,
} from "../sql/tableDesign";
import { hasPrimaryMod, isLetterKey } from "../keyboard";
import { errorText, quoteIdent, type DbObject, type EngineKind } from "../types";
import { DeleteColumnIcon, DeleteIcon, InsertColumnIcon, InsertIcon, LinkIcon, SaveIcon, TableIcon, UniqueIcon } from "./Icons";

type Row = ColumnDraft & { key: string };
type IndexRow = IndexDraft & { key: string };
type RelationRow = RelationDraft & { key: string };
type DesignPane = "column" | "index" | "relation";

export function TableDesigner(props: {
  connectionId: string;
  engine: EngineKind;
  database: string;
  schema: string;
  name: string;
  active: boolean;
  onSaved: (schema: string, name: string) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const types = engineTypes(props.engine);
  const [rows, setRows] = useState<Row[]>([]);
  const [draft, setDraft] = useState(() => blankRow(types[0]));
  const [previous, setPrevious] = useState<ColumnDraft[]>([]);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [reload, setReload] = useState(0);
  const [needsReload, setNeedsReload] = useState(false);
  const [steps, setSteps] = useState<string[]>([]);
  const dragRef = useRef<{ key: string; pointerId: number; startY: number; moved: boolean } | null>(null);
  const dropRef = useRef<{ key: string; after: boolean } | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: string; after: boolean } | null>(null);
  const [preview, setPreview] = useState<{ changes: string[]; risky: boolean; sql: string; decide: (apply: boolean) => void } | null>(null);
  const [naming, setNaming] = useState(false);
  const [schema, setSchema] = useState(props.schema);
  const [tableName, setTableName] = useState(props.name);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      const width = Number(localStorage.getItem("dbmanager.tableDesign.sidebarWidth"));
      return Number.isFinite(width) && width >= 280 && width <= 720 ? width : 420;
    } catch {
      return 420;
    }
  });
  const [pane, setPane] = useState<DesignPane>("column");
  const [indexes, setIndexes] = useState<IndexRow[]>([]);
  const [relations, setRelations] = useState<RelationRow[]>([]);
  const [previousIndexes, setPreviousIndexes] = useState<IndexDraft[]>([]);
  const [previousRelations, setPreviousRelations] = useState<RelationDraft[]>([]);
  const [indexId, setIndexId] = useState("");
  const [relationId, setRelationId] = useState("");
  const [tables, setTables] = useState<DbObject[]>([]);
  const grid = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [paste, setPaste] = useState<string | null>(null);
  const errors = useMemo(() => columnErrors(props.engine, rows), [rows, props.engine]);
  const imported = useMemo(() => paste == null ? [] : parsePastedColumns(props.engine, paste, rows.map(r => r.name)), [paste, rows, props.engine]);
  const snapshot = { rows, indexes, relations, selected, indexId, relationId };
  type Snapshot = typeof snapshot;
  const history = useRef({ past: [] as Snapshot[], future: [] as Snapshot[], last: snapshot, reset: true });
  const focusStart = useRef<Snapshot | null>(null);
  const lastInput = useRef<Element | null>(null);
  useEffect(() => {
    const h = history.current;
    const prev = h.last;
    if (h.reset) {
      h.past = []; h.future = []; h.reset = false;
    } else if (prev.rows !== rows || prev.indexes !== indexes || prev.relations !== relations) {
      const field = document.activeElement;
      if (!(field instanceof HTMLInputElement && field.type === "text" && field === lastInput.current &&
          prev.rows.length === rows.length && prev.indexes.length === indexes.length && prev.relations.length === relations.length)) {
        h.past.push(prev);
        if (h.past.length > 100) h.past.shift();
      }
      lastInput.current = field;
      h.future = [];
    }
    h.last = snapshot;
  });

  function restore(value: Snapshot) {
    history.current.last = value;
    lastInput.current = null;
    setRows(value.rows); setIndexes(value.indexes); setRelations(value.relations);
    setSelected(value.selected); setIndexId(value.indexId); setRelationId(value.relationId);
    setError("");
  }

  function travel(redo: boolean) {
    const h = history.current;
    const next = (redo ? h.future : h.past).pop();
    if (!next) return;
    (redo ? h.past : h.future).push(snapshot);
    restore(next);
  }

  const [focusKey, focusRow] = useState("");
  useLayoutEffect(() => {
    if (!focusKey) return;
    const field = grid.current?.querySelector<HTMLInputElement>('input[data-column-key="' + focusKey + '"]');
    field?.focus();
    field?.select();
    focusRow("");
  }, [focusKey]);

  function duplicateColumn() {
    if (!current) return;
    const stem = current.name.trim() + "_copy";
    let name = stem;
    for (let i = 2; rows.some(r => r.name.toLowerCase() === name.toLowerCase()); i++) name = stem + i;
    const copy = { ...current, key: nextKey(), name, originalName: "", primaryKey: false, identity: false };
    if (current.identity || current.primaryKey || indexes.some(i => i.unique && i.columns.includes(current.name)))
      setError("Copied without Identity, primary key or unique indexes.");
    setRows([...rows.slice(0, currentPosition + 1), copy, ...rows.slice(currentPosition + 1)]);
    setSelected(copy.key);
    focusRow(copy.key);
  }

  const [refColumns, setRefColumns] = useState<string[]>([]);

  useEffect(() => {
    const dirty = schema.trim() !== props.schema.trim() || tableName.trim() !== props.name.trim()
      || designSnapshot(rows.map(draftOf), indexes.map(indexDraft), relations.map(relationDraft))
        !== designSnapshot(previous, previousIndexes, previousRelations);
    props.onDirtyChange(dirty);
  }, [schema, tableName, rows, indexes, relations, previous, previousIndexes, previousRelations, props.schema, props.name, props.onDirtyChange]);

  useEffect(() => {
    try {
      localStorage.setItem("dbmanager.tableDesign.sidebarWidth", String(sidebarWidth));
    } catch {
      // Resizing remains available when local storage is unavailable.
    }
  }, [sidebarWidth]);

  useEffect(() => {
    history.current.reset = true;
    const base = engineTypes(props.engine);
    setSchema(props.schema);
    setTableName(props.name);
    if (!props.name) {
      setRows([]);
      setPrevious([]);
      setIndexes([]);
      setRelations([]);
      setPreviousIndexes([]);
      setPreviousRelations([]);
      setIndexId("");
      setRelationId("");
      setSelected("");
      setError("");
      return;
    }
    let cancel = false;
    void (async () => {
      try {
        const columns = await listColumns(props.connectionId, props.database, props.schema, props.name);
        if (cancel) return;
        let catalogError = "";
        const read = async (sql: string) => {
          try {
            return await readCatalog(props.connectionId, props.database, sql);
          } catch (reason) {
            if (!catalogError) catalogError = errorText(reason);
            return [];
          }
        };
        const [commentRows, indexRows, relationRows, identityRows] = await Promise.all([
          read(columnCommentSql(props.engine, props.database, props.schema, props.name)),
          read(indexCatalogSql(props.engine, props.database, props.schema, props.name)),
          read(relationCatalogSql(props.engine, props.database, props.schema, props.name)),
          read(identityCatalogSql(props.engine, props.database, props.schema, props.name)),
        ]);
        if (cancel) return;
        const comments = parseComments(commentRows);
        const loaded = columns.map((column) => {
          const row = fromInfo(column.name, column.dataType, column.nullable, column.primaryKey, base[0]);
          row.comment = comments.get(column.name.toLowerCase()) ?? "";
          const identity = identityRows.find((item) => item[0]?.toLowerCase() === column.name.toLowerCase());
          row.identity = Boolean(identity);
          if (identity) {
            row.seed = Number(identity[1]) || 1;
            row.increment = Number(identity[2]) || 1;
          }
          return row;
        });
        const next = loaded;
        const loadedIndexes = parseIndexes(indexRows).map(indexRow);
        const loadedRelations = parseRelations(props.engine, relationRows).map(relationRow);
        setRows(next);
        history.current.reset = true;
        setPrevious(loaded.map(draftOf));
        setIndexes(loadedIndexes);
        setPreviousIndexes(loadedIndexes.map(indexDraft));
        setRelations(loadedRelations);
        setPreviousRelations(loadedRelations.map(relationDraft));
        setIndexId(loadedIndexes[0]?.key ?? "");
        setRelationId(loadedRelations[0]?.key ?? "");
        setSelected(next[0]?.key ?? "");
        setError(catalogError);
        if (!catalogError) setNeedsReload(false);
      } catch (reason) {
        if (!cancel) setError(errorText(reason));
      }
    })();
    return () => {
      cancel = true;
    };
  }, [props.connectionId, props.database, props.engine, props.name, props.schema, reload]);

  useEffect(() => {
    if (!props.connectionId || !props.database) return;
    let cancel = false;
    listObjects(props.connectionId, props.database)
      .then((objects) => {
        if (!cancel) setTables(objects.filter((object) => object.kind === "table"));
      })
      .catch(() => {
        if (!cancel) setTables([]);
      });
    return () => {
      cancel = true;
    };
  }, [props.connectionId, props.database]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!props.active || busy || paste != null || event.isComposing) return;
      const element = event.target as HTMLElement;
      const text = element.matches("textarea,input:not([type=checkbox]),[contenteditable=true]");
      if (!naming && !document.querySelector(".overlay") && element.closest(".table-design")) {
        if (event.key === "Insert" && !event.shiftKey && !event.ctrlKey) {
          event.preventDefault(); insertColumn(); return;
        }
        if (hasPrimaryMod(event) && isLetterKey(event, "d")) {
          event.preventDefault(); duplicateColumn(); return;
        }
        if (!text && event.key === "Delete" && element.closest(".td-grid")) {
          event.preventDefault(); deleteColumn(); return;
        }
        if (!text && hasPrimaryMod(event) && (isLetterKey(event,"z") || isLetterKey(event,"y"))) {
          event.preventDefault(); travel(event.shiftKey || isLetterKey(event,"y")); return;
        }
      }
      if (props.active && hasPrimaryMod(event) && isLetterKey(event, "s")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!busy) void save(naming);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const current = rows.find((row) => row.key === selected) ?? rows[0];
  const defaultChoices = current && !current.identity ? defaultPresets(props.engine, current.dataType) : [];
  const currentPosition = rows.findIndex((row) => row.key === current?.key);
  const canMoveUp = currentPosition > 0 && Boolean(current?.name.trim());
  const canMoveDown = currentPosition >= 0 && Boolean(current?.name.trim()) && Boolean(rows[currentPosition + 1]?.name.trim());
  const currentIndex = indexes.find((item) => item.key === indexId) ?? null;
  const currentRelation = relations.find((item) => item.key === relationId) ?? null;
  const namedColumns = rows.map((row) => row.name.trim()).filter((name) => name !== "");

  useEffect(() => {
    setRefColumns([]);
    if (!currentRelation?.refTable || !props.connectionId) {
      return;
    }
    let cancel = false;
    const database = props.engine === "mysql" && currentRelation.refSchema ? currentRelation.refSchema : props.database;
    const schemaName = props.engine === "mysql" ? props.database : currentRelation.refSchema;
    listColumns(props.connectionId, database, schemaName, currentRelation.refTable)
      .then((columns) => {
        if (!cancel) setRefColumns(columns.map((column) => column.name));
      })
      .catch(() => {
        if (!cancel) setRefColumns(currentRelation.refColumns);
      });
    return () => {
      cancel = true;
    };
  }, [props.connectionId, props.database, props.engine, currentRelation?.refSchema, currentRelation?.refTable]);
  const knownTypes = useMemo(() => {
    const extra = rows.map((row) => row.dataType).filter((type) => type && !types.includes(type));
    return [...types, ...new Set(extra)];
  }, [rows, types]);

  function update(key: string, patch: Partial<Row>) {
    const original = rows.find(row => row.key === key);
    if (patch.identity && original?.defaultValue && !window.confirm("Identity requires removing the default value. Continue?")) return;
    if (patch.dataType && original?.defaultValue && patch.dataType !== original.dataType)
      setError("Default preserved. Check compatibility with " + patch.dataType + ".");
    setRows((items) => {
      const next = items.map((row) => {
        if (row.key !== key) return row;
        const merged = { ...row, ...patch };
        if (patch.dataType && sizedType(patch.dataType) && !row.length) merged.length = 50;
        if (patch.dataType && decimalType(patch.dataType)) {
          if (!row.precision) merged.precision = 18;
          if (!row.scale) merged.scale = 0;
        }
        if (patch.dataType && !integerType(patch.dataType)) merged.identity = false;
        if (patch.identity === true) merged.defaultValue = "";
        if (merged.primaryKey || merged.identity) merged.nullable = false;
        return merged;
      });
      return next;
    });
    if (patch.name === undefined) return;
    const from = original?.name.trim() || original?.originalName || "";
    const to = patch.name;
    if (!from || !to.trim() || from === to) return;
    const swap = (columns: string[]) => columns.map((column) => (column.toLowerCase() === from.toLowerCase() ? to : column));
    setIndexes((items) => items.map((item) => ({ ...item, columns: swap(item.columns) })));
    setRelations((items) => items.map((item) => ({ ...item, columns: swap(item.columns) })));
  }

  function toggleKey(key: string) {
    setRows((items) =>
      items.map((row) => {
        if (row.key !== key || !row.name.trim()) return row;
        const primaryKey = !row.primaryKey;
        return { ...row, primaryKey, nullable: primaryKey ? false : row.nullable };
      }),
    );
  }

  function reorderColumn(sourceKey: string, targetKey: string, after: boolean) {
    if (sourceKey === targetKey) return;
    setRows((items) => {
      const moved = items.find((item) => item.key === sourceKey);
      if (!moved?.name.trim()) return items;
      const next = items.filter((item) => item.key !== sourceKey);
      const index = next.findIndex((item) => item.key === targetKey);
      if (index < 0) return items;
      next.splice(index + (after ? 1 : 0), 0, moved);
      return next;
    });
    setSelected(sourceKey);
  }

  function moveColumn(direction: -1 | 1) {
    if (busy || (direction === -1 ? !canMoveUp : !canMoveDown)) return;
    setRows((items) => {
      const index = items.findIndex((item) => item.key === current?.key);
      const target = index + direction;
      if (index < 0 || target < 0 || target >= items.length || !items[target].name.trim()) return items;
      const next = items.slice();
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function insertColumn() {
    const row = blankRow(types[0]);
    setRows((items) => {
      const index = Math.max(0, items.findIndex((item) => item.key === selected));
      const next = items.slice();
      next.splice(index, 0, row);
      return next;
    });
    setSelected(row.key);
    focusRow(row.key);
  }

  function addIndex() {
    const row: IndexRow = {
      key: nextKey(),
      name: freshName("IX", props.name || tableName || "Table", indexes.map((item) => item.name)),
      originalName: "",
      unique: false,
      kind: defaultIndexKind(props.engine),
      columns: [],
    };
    setIndexes((items) => [...items, row]);
    setIndexId(row.key);
    setPane("index");
  }

  function addRelation() {
    const row: RelationRow = {
      key: nextKey(),
      name: freshName("FK", props.name || tableName || "Table", relations.map((item) => item.name)),
      originalName: "",
      columns: [],
      refSchema: props.engine === "mysql" ? "" : props.schema,
      refTable: "",
      refColumns: [],
      onDelete: "NO ACTION",
      onUpdate: "NO ACTION",
    };
    setRelations((items) => [...items, row]);
    setRelationId(row.key);
    setPane("relation");
  }

  function patchIndex(key: string, patch: Partial<IndexRow>) {
    setIndexes((items) => items.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  }

  function patchRelation(key: string, patch: Partial<RelationRow>) {
    setRelations((items) => items.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  }

  function deleteColumn() {
    if (!current) return;
    const affected = [...indexes, ...relations].filter(item => item.columns.includes(current.name));
    if (affected.length && !window.confirm("Remove dependent indexes and relationships too?\n" + affected.map(i => i.name).join("\n"))) return;
    setIndexes(indexes.filter(i => !affected.includes(i)));
    setRelations(relations.filter(i => !affected.includes(i)));
    const next = rows.filter(row => row.key !== current.key);
    grid.current?.focus({ preventScroll: true });
    setRows(next);
    setSelected(next[Math.min(currentPosition, next.length - 1)]?.key ?? "");
  }

  function startSplit(event: ReactMouseEvent) {
    event.preventDefault();
    const startX = event.clientX;
    const sidebar = event.currentTarget.nextElementSibling;
    const startWidth = sidebar?.getBoundingClientRect().width ?? sidebarWidth;
    const move = (moveEvent: MouseEvent) =>
      setSidebarWidth(Math.max(280, Math.min(720, startWidth + startX - moveEvent.clientX)));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  function rememberSaved(columns: Row[]) {
    history.current.reset = true;
    focusStart.current = null;
    setRows((items) => items.map((row) => (row.name.trim() ? { ...row, originalName: row.name } : row)));
    setPrevious(columns.map((column) => ({ ...draftOf(column), originalName: column.name })));
    setIndexes((items) => items.map((item) => ({ ...item, originalName: item.name.trim() })));
    setPreviousIndexes(indexes.map((item) => ({ ...indexDraft(item), originalName: item.name.trim() })));
    setRelations((items) => items.map((item) => ({ ...item, originalName: item.name.trim() })));
    setPreviousRelations(relations.map((item) => ({ ...relationDraft(item), originalName: item.name.trim() })));
  }

  async function reloadAfterFailure() {
    if (busy || !window.confirm("Reload the server definition? This discards unsaved designer edits.")) return;
    setBusy(true);
    try {
      const objects = await listObjects(props.connectionId, props.database);
      const targetSchema = props.engine === "mysql" ? props.database : schema.trim();
      const found = objects.find(o => o.kind === "table" && o.name === tableName.trim() &&
        (props.engine === "mysql" || o.schema === targetSchema)) ||
        objects.find(o => o.kind === "table" && o.name === props.name &&
          (props.engine === "mysql" || o.schema === props.schema));
      if (!found) {
        if (props.name) throw new Error("Table not found. Check the schema before retrying.");
        setNeedsReload(false);
        setError("Table not found on server. Review the draft before retrying.");
        return;
      }
      setNaming(false);
      if (found.name !== props.name || (props.engine !== "mysql" && found.schema !== props.schema)) {
        props.onSaved(props.engine === "mysql" ? props.database : found.schema, found.name);
      }
      setReload(n => n + 1);
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }

  async function save(force: boolean) {
    if (saving.current || needsReload || paste != null) return;
    const invalid = errors.findIndex(Boolean);
    if (invalid >= 0) {
      setError(errors[invalid]); setSelected(rows[invalid].key); focusRow(rows[invalid].key); return;
    }
    const columns = rows.filter((row) => row.name.trim());
    if (!columns.length) {
      setError("Add at least one column.");
      return;
    }
    if (!props.name && !force) {
      setNaming(true);
      setTableName("");
      return;
    }
    const name = tableName.trim();
    const schemaName = props.engine === "mysql" ? props.database : schema.trim();
    const originalSchema = props.engine === "mysql" ? props.database : props.schema.trim();
    if (!name) {
      setError("Table name is required.");
      return;
    }
    if (props.engine !== "mysql" && !schemaName) {
      setError("Schema is required.");
      return;
    }
    if (!props.connectionId) {
      setError("Connect to a database before saving the table.");
      return;
    }
    saving.current = true;
    let applying = false;
    setSteps([]);
    setBusy(true);
    setError("");
    try {
      const creating = !props.name;
      for (const relation of relations) {
        if (!relation.refTable || !relation.columns.length || relation.columns.length !== relation.refColumns.length)
          throw new Error("Complete the column pairs for " + relation.name);
        if (previousRelations.some(old => JSON.stringify(old) === JSON.stringify(relationDraft(relation))) &&
          relation.columns.every(name => previous.some(p => p.name === name && p.dataType === columns.find(c => c.name === name)?.dataType))) continue;
        const remote = relation.refTable === name && relation.refSchema === schemaName ? columns :
          await listColumns(props.connectionId, props.engine === "mysql" ? relation.refSchema || props.database : props.database,
            relation.refSchema, relation.refTable);
        relation.columns.forEach((local, i) => {
          const left = columns.find(c => c.name === local);
          const right = remote.find(c => c.name === relation.refColumns[i]);
          if (!left || !right || !compatibleTypes(left.dataType, right.dataType))
            throw new Error(relation.name + ": incompatible or missing columns " + local + " / " + relation.refColumns[i]);
        });
      }
      let constraint = "";
      const keysChanged = !creating && pkList(previous) !== pkList(columns);
      if (keysChanged) {
        const lookup = await executeSql(
          props.connectionId,
          props.database,
          primaryKeyLookupSql(props.engine, props.database, originalSchema, props.name),
          20,
        );
        const failed = lookup.messages.find((message) => message.level === "error");
        if (failed) throw new Error(failed.text);
        constraint = lookup.resultSets[0]?.rows[0]?.[0] ?? "";
      }
      const change = buildTableStatements({
        engine: props.engine,
        schema: schemaName,
        originalSchema,
        name: creating ? name : props.name,
        creating,
        previous,
        next: columns,
        primaryKey: constraint,
        previousIndexes,
        nextIndexes: indexes,
        previousRelations,
        nextRelations: relations,
      });
      if (change.error) throw new Error(change.error);
      if (!creating) {
        const rename = renameTableSql(props.engine, schemaName, props.name, name);
        if (rename) change.statements.push(rename);
      }
      if (change.statements.length || change.mysqlOrder) {
        const sql = [
          ...change.statements,
          ...(change.mysqlOrder ? ["-- MySQL will then reorder columns using the updated server definition: " + change.mysqlOrder.join(", ")] : []),
        ].join("\n\n");
        const changes = [
          ...previous.filter(old => !columns.some(c => c.originalName === old.name)).map(c => "Remove: " + c.name),
          ...columns.flatMap(c => {
            const old = previous.find(p => p.name === c.originalName);
            if (!old) return ["Add: " + c.name];
            return JSON.stringify(draftOf(c)) !== JSON.stringify(old) ? ["Edit: " + old.name + " -> " + c.name] : [];
          }),
          ...(JSON.stringify(relations.map(relationDraft)) !== JSON.stringify(previousRelations) ? ["Relationships: review foreign key changes"] : []),
          ...(JSON.stringify(indexes.map(indexDraft)) !== JSON.stringify(previousIndexes) ? ["Edit: indexes"] : []),
        ];
        const risky = /\b(DROP|TRUNCATE|DELETE)\b/i.test(sql) || columns.some(c =>
          previous.some(p => p.name === c.originalName && (p.dataType !== c.dataType ||
            (c.length > 0 && (p.length < 0 || p.length > c.length)) || p.precision > c.precision || p.scale > c.scale)));
        const approved = await new Promise<boolean>(resolve => {
          setPreview({ sql, changes, risky, decide: apply => { setPreview(null); resolve(apply); } });
        });
        if (!approved) return;
      }
      const pending = [...change.statements, ...(change.mysqlOrder ? ["Reorder MySQL columns"] : [])];
      const completed: string[] = [];
      const apply = async (statement: () => Promise<string>) => {
        applying = true;
        const label = pending.shift()!;
        setSteps([...completed, "Running: " + label, ...pending.map(s => "Pending: " + s)]);
        try {
          const sql = await statement();
          const response = await executeSql(props.connectionId, props.database, sql, 20);
          const failure = response.messages.find(m => m.level === "error" || m.level === "warn");
          if (failure) throw new Error(failure.text);
          completed.push("Applied: " + label);
          setSteps([...completed, ...pending.map(s => "Pending: " + s)]);
        } catch (reason) {
          setSteps([...completed, "Failed or unconfirmed: " + label, ...pending.map(s => "Not run: " + s)]);
          throw reason;
        }
      };
      for (const statement of change.statements) await apply(async () => statement);
      const order = change.mysqlOrder;
      if (order) await apply(async () => {
        const quote = (part: string) => quoteIdent("mysql", part);
        const definition = await readCatalog(props.connectionId, props.database,
          "SHOW CREATE TABLE " + quote(schemaName) + "." + quote(name));
        return reorderMysqlColumns(schemaName, name, order, definition[0]?.[1] ?? "");
      });
      rememberSaved(columns);
      setNaming(false);
      props.onSaved(schemaName, name);
    } catch (reason) {
      if (applying) { setNeedsReload(true); setNaming(false); }
      setError(errorText(reason));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="table-design">
      <div className="table-design-bar">
        <button disabled={busy} onClick={() => travel(false)} title="Undo structural edit (Ctrl+Z)">Undo</button>
        <button disabled={busy} onClick={() => travel(true)} title="Redo structural edit (Ctrl+Y)">Redo</button>
        <button disabled={busy || !current} onClick={duplicateColumn} title="Duplicate column (Ctrl+D)">Duplicate</button>
        <button disabled={busy} onClick={() => setPaste("")}>Paste columns</button>
        <button aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{collapsed ? "Show properties" : "Hide properties"}</button>
        <button type="button" title="Set Primary Key" disabled={!current?.name.trim() || busy} onClick={() => current && toggleKey(current.key)}>
          <KeyIcon />
          <span>Primary Key</span>
        </button>
        <button
          type="button"
          title={current?.originalName ? "Identity can only be changed for a new column" : "Toggle Identity Column"}
          aria-pressed={current?.identity ?? false}
          disabled={busy || !current?.name.trim() || !integerType(current.dataType) || Boolean(current.originalName)}
          onClick={() => current && update(current.key, { identity: !current.identity })}
        >
          <span aria-hidden="true">1↗</span>
          <span>Identity Column</span>
        </button>
        <button type="button" title="Insert Column" disabled={busy} onClick={insertColumn}>
          <InsertColumnIcon />
          <span>Insert Column</span>
        </button>
        <button type="button" title="Delete Column" disabled={busy || !current} onClick={deleteColumn}>
          <DeleteColumnIcon />
          <span>Delete Column</span>
        </button>
        <button type="button" title="Move selected column up" disabled={busy || !canMoveUp} onClick={() => moveColumn(-1)}>
          <span aria-hidden="true">↑</span>
          <span>Move Up</span>
        </button>
        <button type="button" title="Move selected column down" disabled={busy || !canMoveDown} onClick={() => moveColumn(1)}>
          <span aria-hidden="true">↓</span>
          <span>Move Down</span>
        </button>
        <span className="spacer" />
        {props.name ? (
          <label className="td-schema">
            Table
            <input
              aria-label="Table name"
              value={tableName}
              disabled={busy}
              onChange={(event) => setTableName(event.target.value)}
            />
          </label>
        ) : null}
        {props.engine === "mysql" ? null : (
          <label className="td-schema">
            Schema
            <input
              value={schema}
              disabled={busy}
              title="Schema (new names are created on save)"
              onChange={(event) => setSchema(event.target.value)}
            />
          </label>
        )}
        <button type="button" className="diagram-go" title="Save (Ctrl+S)" disabled={busy || needsReload} onClick={() => void save(false)}>
          <SaveIcon />
          <span>{busy ? "Saving..." : "Save"}</span>
        </button>
      </div>
      <div className="td-workspace">
      <div className="td-main">
      <fieldset className="td-fields" disabled={busy}
        onFocusCapture={event => {
          if (event.target instanceof HTMLInputElement) {
            const key = event.target.closest("tr")?.dataset.columnKey;
            focusStart.current = { ...snapshot, selected: key ?? selected };
            lastInput.current = null;
          }
        }}
        onKeyDown={event => {
          if (event.defaultPrevented || event.nativeEvent.isComposing) return;
          const input = event.target as HTMLInputElement;
          if (!(input instanceof HTMLInputElement)) return;
          if (event.key === "Escape" && focusStart.current) {
            event.preventDefault();
            const past = history.current.past;
            const last = past[past.length - 1];
            if (last && last.rows === focusStart.current.rows && last.indexes === focusStart.current.indexes &&
                last.relations === focusStart.current.relations) past.pop();
            restore(focusStart.current);
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            const cell = input.closest("td");
            const next = cell?.parentElement?.nextElementSibling?.children[cell.cellIndex]?.querySelector<HTMLInputElement>("input:not(:disabled)")
              ?? cell?.parentElement?.nextElementSibling?.querySelector<HTMLInputElement>("input");
            if (next) next.focus();
            else if (!cell) input.blur();
          }
        }}>
      <div className="td-grid" ref={grid} tabIndex={-1} aria-label="Table columns"
        onPaste={event => {
          const value = event.clipboardData.getData("text/plain");
          if (/[\t\n]/.test(value.trimEnd()) || value.includes("\t")) { event.preventDefault(); setPaste(value); }
        }}>
        <table className="td-table">
          <thead>
            <tr>
              <th className="td-gutter" aria-label="Column selector" />
              <th>Column Name</th>
              <th>Data Type</th>
              <th className="td-null">Allow Nulls</th>
            </tr>
          </thead>
          <tbody>
            {/* Keep the same input mounted as the draft becomes a regular column. */}
            {[...rows, draft].map((row, index) => row === draft ? (
              <tr key={row.key} className="td-new-row">
                <td className="td-gutter">*</td>
                <td><input aria-label="New column name" value=""
                  onChange={(event) => {
                    const name = event.target.value;
                    if (!name) return;
                    setRows((items) => [...items, { ...row, name }]);
                    setSelected(row.key);
                    setDraft(blankRow(types[0]));
                  }} /></td>
                <td /><td />
              </tr>
            ) : (
              <tr key={row.key}
                data-column-key={row.key}
                className={[row.key === current?.key ? "selected" : "", dropTarget?.key === row.key ? (dropTarget.after ? "td-drop-after" : "td-drop-before") : ""].join(" ")}
                onFocus={() => setSelected(row.key)} onMouseDown={() => setSelected(row.key)}>
                <td className="td-gutter">
                  <button type="button" tabIndex={-1} className="td-row-handle"
                    aria-label={`Select or drag ${row.name || "column"}`} title="Drag to reorder columns. Use Move Up / Move Down for keyboard access."
                    onClick={() => setSelected(row.key)}
                    onPointerDown={(event) => {
                      if (busy || event.button !== 0 || !row.name.trim()) return;
                      event.preventDefault();
                      event.currentTarget.focus();
                      dragRef.current = { key: row.key, pointerId: event.pointerId, startY: event.clientY, moved: false };
                      event.currentTarget.setPointerCapture(event.pointerId);
                      setSelected(row.key);
                    }}
                    onPointerMove={(event) => {
                      const drag = dragRef.current;
                      if (!drag || drag.pointerId !== event.pointerId) return;
                      if (!drag.moved && Math.abs(event.clientY - drag.startY) < 4) return;
                      drag.moved = true;
                      const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest("tr[data-column-key]");
                      if (!(hit instanceof HTMLTableRowElement)) return;
                      const key = hit.dataset.columnKey;
                      if (!key || !rows.some((item) => item.key === key && item.name.trim())) return;
                      const bounds = hit.getBoundingClientRect();
                      const next = { key, after: event.clientY >= bounds.top + bounds.height / 2 };
                      dropRef.current = next;
                      setDropTarget((currentTarget) => currentTarget?.key === next.key && currentTarget.after === next.after ? currentTarget : next);
                    }}
                    onPointerUp={(event) => {
                      const drag = dragRef.current;
                      if (!drag || drag.pointerId !== event.pointerId) return;
                      const target = dropRef.current;
                      dragRef.current = null;
                      dropRef.current = null;
                      setDropTarget(null);
                      if (!drag.moved || !target) return;
                      reorderColumn(drag.key, target.key, target.after);
                    }}
                    onPointerCancel={() => {
                      dragRef.current = null;
                      dropRef.current = null;
                      setDropTarget(null);
                    }}>
                    {row.primaryKey ? <KeyIcon /> : <span aria-hidden="true">{row.key === current?.key ? "▸" : "⋮"}</span>}
                  </button>
                </td>
                <td>
                  <input
                    value={row.name}
                    data-column-key={row.key}
                    aria-invalid={!!errors[index]} title={errors[index] || row.name}
                    aria-label="Column Name"
                    onChange={(event) => update(row.key, { name: event.target.value })}
                  />
                  {errors[index] && <small className="td-invalid">{errors[index]}</small>}
                  <span className="td-flags">
                    {row.primaryKey && <b title="Primary key" style={{ color: "#bc8900" }}>PK </b>}
                    {relations.some(r => r.columns.includes(row.name)) && <b title="Foreign key" style={{ color: "#2685d0" }}>FK </b>}
                    {indexes.some(i => i.unique && i.columns.includes(row.name)) && <b title="Unique index">UQ </b>}
                    {row.identity && <b title="Identity column">ID</b>}
                  </span>
                </td>
                <td>
                  <SearchableSelect value={row.dataType} label={formatColumnType(row)} options={knownTypes}
                    onChange={(dataType) => update(row.key, { dataType })} />
                </td>
                <td className="td-null">
                  <input
                    type="checkbox"
                    aria-label="Allow Nulls"
                    checked={row.nullable}
                    disabled={row.primaryKey || row.identity}
                    onChange={(event) => update(row.key, { nullable: event.target.checked })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!collapsed && <><div className="splitter-v" role="separator" aria-orientation="vertical" aria-label="Resize table properties" onMouseDown={startSplit} />
      <div className="td-props" style={{ width: sidebarWidth }}>
        <div className="td-caption">{current?.name || "Select or add a column"}</div>
        <div className="td-tabs">
          <button type="button" className={pane === "column" ? "active" : ""} onClick={() => setPane("column")}>
            <TableIcon size={14} />
            Column Properties
          </button>
          <button type="button" className={pane === "index" ? "active" : ""} onClick={() => setPane("index")}>
            <UniqueIcon size={14} />
            Indexes{indexes.length ? ` (${indexes.length})` : ""}
          </button>
          <button type="button" className={pane === "relation" ? "active" : ""} onClick={() => setPane("relation")}>
            <LinkIcon size={14} />
            Relations{relations.length ? ` (${relations.length})` : ""}
          </button>
        </div>
        {pane === "index" ? (
          <DesignList
            empty="No indexes yet."
            addLabel="Add Index"
            selected={indexId}
            rows={indexes.map((item) => ({
              key: item.key,
              title: item.name || "Index",
              detail: `${item.unique ? "Unique " : ""}${item.kind} (${item.columns.join(", ")})`,
            }))}
            onAdd={addIndex}
            onSelect={setIndexId}
            onDelete={() => {
              setIndexes((items) => items.filter((item) => item.key !== indexId));
              setIndexId("");
            }}
          >
            {currentIndex ? (
              <>
                <Property label="Name">
                  <input value={currentIndex.name} aria-label="Index name" onChange={(event) => patchIndex(currentIndex.key, { name: event.target.value })} />
                </Property>
                <Property label="Unique">
                  <select
                    value={currentIndex.unique ? "yes" : "no"}
                    disabled={!uniqueIndexAllowed(props.engine, currentIndex.kind)}
                    onChange={(event) => patchIndex(currentIndex.key, { unique: event.target.value === "yes" })}
                  >
                    <option value="no">No</option>
                    <option value="yes">Yes</option>
                  </select>
                </Property>
                <Property label="Type">
                  <select
                    value={currentIndex.kind}
                    aria-label="Index type"
                    onChange={(event) => {
                      const kind = event.target.value;
                      patchIndex(currentIndex.key, { kind, unique: uniqueIndexAllowed(props.engine, kind) ? currentIndex.unique : false });
                    }}
                  >
                    {indexOptions(props.engine, currentIndex.kind).map((kind) => (
                      <option key={kind} value={kind}>
                        {kind}
                      </option>
                    ))}
                  </select>
                </Property>
                <Property label="Columns">
                  <ColumnPicker
                    columns={namedColumns}
                    selected={currentIndex.columns}
                    onChange={(columns) => patchIndex(currentIndex.key, { columns })}
                  />
                </Property>
              </>
            ) : null}
          </DesignList>
        ) : null}
        {pane === "relation" ? (
          <DesignList
            empty="No relationships yet."
            addLabel="Add Relation"
            selected={relationId}
            rows={relations.map((item) => ({
              key: item.key,
              title: item.name || "Relation",
              detail: item.refTable ? `${item.columns.join(", ")} → ${item.refSchema ? `${item.refSchema}.` : ""}${item.refTable}` : "Choose a table",
            }))}
            onAdd={addRelation}
            onSelect={setRelationId}
            onDelete={() => {
              setRelations((items) => items.filter((item) => item.key !== relationId));
              setRelationId("");
            }}
          >
            {currentRelation ? (
              <div className="td-relation-editor">
                <div className="td-relation-intro">
                  <strong>Foreign key relationship</strong>
                  <span>Connect columns in this table to matching columns in another table. Column pairs are matched by their order.</span>
                </div>
                <Property label="Constraint Name">
                  <input value={currentRelation.name} aria-label="Relation name" onChange={(event) => patchRelation(currentRelation.key, { name: event.target.value })} />
                </Property>
                <section className="td-relation-target">
                  <div className="td-relation-section-title">Referenced table</div>
                  <select
                    value={tableValue(currentRelation.refSchema, currentRelation.refTable)}
                    aria-label="Referenced table"
                    onChange={(event) => {
                      const [refSchema, refTable] = event.target.value.split("\\0");
                      patchRelation(currentRelation.key, { refSchema: refSchema ?? "", refTable: refTable ?? "", refColumns: [] });
                    }}
                  >
                    <option value="">Choose a table</option>
                    {relationTables(tables, currentRelation).map((table) => (
                      <option key={tableValue(table.schema, table.name)} value={tableValue(table.schema, table.name)}>
                        {table.schema ? `${table.schema}.${table.name}` : table.name}
                      </option>
                    ))}
                  </select>
                </section>
                <div className="td-relation-mapping">
                  <section className="td-relation-map-side">
                    <div className="td-relation-section-title">Local columns</div>
                    <span className="td-relation-caption">Columns in {props.name || tableName || "this table"}</span>
                    <ColumnPicker
                      columns={namedColumns}
                      selected={currentRelation.columns}
                      onChange={(columns) => patchRelation(currentRelation.key, { columns })}
                    />
                  </section>
                  <div className="td-relation-map-arrow" aria-hidden="true">→</div>
                  <section className="td-relation-map-side">
                    <div className="td-relation-section-title">Referenced columns</div>
                    <span className="td-relation-caption">{currentRelation.refTable || "Select a referenced table first"}</span>
                    <ColumnPicker
                      columns={refColumns}
                      selected={currentRelation.refColumns}
                      onChange={(columns) => patchRelation(currentRelation.key, { refColumns: columns })}
                    />
                  </section>
                </div>
                <div className="td-relation-pairs" aria-live="polite">
                  {currentRelation.columns.length === 0 && currentRelation.refColumns.length === 0 ? (
                    <span>Select one or more columns on both sides to define the mapping.</span>
                  ) : currentRelation.columns.length !== currentRelation.refColumns.length ? (
                    <span className="td-relation-warning">Select the same number of columns on both sides. Pair order determines the mapping.</span>
                  ) : currentRelation.columns.map((column, index) => (
                    <div className="td-relation-pair" key={`${column}-${currentRelation.refColumns[index]}-${index}`}>
                      <code>{column}</code><span>→</span><code>{currentRelation.refColumns[index]}</code>
                    </div>
                  ))}
                </div>
                <section className="td-relation-actions">
                  <div className="td-relation-section-title">Referential actions</div>
                  <div className="td-relation-action-grid">
                    <Property label="On Delete">
                      <select value={currentRelation.onDelete} onChange={(event) => patchRelation(currentRelation.key, { onDelete: event.target.value })}>
                        {actionOptions(props.engine, currentRelation.onDelete).map((action) => <option key={action} value={action}>{action}</option>)}
                      </select>
                    </Property>
                    <Property label="On Update">
                      <select value={currentRelation.onUpdate} onChange={(event) => patchRelation(currentRelation.key, { onUpdate: event.target.value })}>
                        {actionOptions(props.engine, currentRelation.onUpdate).map((action) => <option key={action} value={action}>{action}</option>)}
                      </select>
                    </Property>
                  </div>
                </section>
              </div>
            ) : null}
          </DesignList>
        ) : null}
        {pane === "column" && current ? (
          <>
            <details open><summary className="td-group">General</summary>
            <Property label="(Name)">
              <input value={current.name} onChange={(event) => update(current.key, { name: event.target.value })} />
            </Property>
            <Property label="Data Type">
              <SearchableSelect value={current.dataType} options={knownTypes}
                onChange={(dataType) => update(current.key, { dataType })} />
            </Property>
            <Property label="Length">
              <input
                type="number" min={0} step={1} aria-label="Column length"
                placeholder={props.engine === "mssql" ? "MAX where supported" : "Length"}
                value={sizedType(current.dataType) ? String(current.length || "") : ""}
                disabled={!sizedType(current.dataType)}
                onChange={(event) => update(current.key, { length: Number(event.target.value) })}
              />
            </Property>
            <Property label="Precision">
              <input
                type="number" min={1} step={1} aria-label="Column precision"
                value={decimalType(current.dataType) ? String(current.precision || "") : ""}
                disabled={!decimalType(current.dataType)}
                onChange={(event) => update(current.key, { precision: Number(event.target.value) })}
              />
            </Property>
            <Property label="Scale">
              <input
                type="number" min={0} step={1} aria-label="Column scale"
                value={decimalType(current.dataType) ? String(current.scale || "") : ""}
                disabled={!decimalType(current.dataType)}
                onChange={(event) => update(current.key, { scale: Number(event.target.value) })}
              />
            </Property>
            <Property label="Allow Nulls">
              <select
                value={current.nullable ? "yes" : "no"}
                disabled={current.primaryKey || current.identity}
                onChange={(event) => update(current.key, { nullable: event.target.value === "yes" })}
              >
                <option value="yes">Yes</option>
                <option value="no">No</option>
              </select>
            </Property>
            <Property label="Default Value or Binding">
              <input
                value={current.defaultValue}
                disabled={current.identity}
                aria-label="Default Value or Binding"
                placeholder={current.identity ? "" : "SQL expression"}
                onChange={(event) => update(current.key, { defaultValue: event.target.value })}
              />
            </Property>
            {defaultChoices.length > 0 ? (
              <div className="td-default-assistant" aria-label="Default value suggestions">
                <span className="td-default-caption">
                  {props.engine === "mssql" ? "SQL Server" : props.engine === "postgres" ? "PostgreSQL" : "MySQL"} · {current.dataType}
                </span>
                <div className="td-default-presets">
                  {defaultChoices.map((preset) => {
                    const active = current.defaultValue.trim() === preset.value;
                    return (
                      <button
                        type="button"
                        key={preset.value}
                        className={active ? "on" : ""}
                        aria-pressed={active}
                        title={`${preset.label} (${preset.value}). Inserts into the draft. The table changes when you save.`}
                        onClick={() => update(current.key, { defaultValue: preset.value })}
                      >
                        <span>{preset.label}</span>
                        <code>{preset.value}</code>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
            <Property label="Comment">
              <textarea
                className="td-comment"
                value={current.comment}
                aria-label="Comment"
                onChange={(event) => update(current.key, { comment: event.target.value })}
              />
            </Property>
            </details><details open><summary className="td-group">Identity Specification</summary>
            <Property label="(Is Identity)">
              <select
                value={current.identity ? "yes" : "no"}
                disabled={busy || !integerType(current.dataType) || Boolean(current.originalName)}
                onChange={(event) => update(current.key, { identity: event.target.value === "yes", nullable: event.target.value === "yes" ? false : current.nullable })}
              >
                <option value="yes">Yes</option>
                <option value="no">No</option>
              </select>
            </Property>
            <Property label="Identity Increment">
              <input
                value={current.identity ? String(current.increment || 1) : ""}
                disabled={busy || !current.identity || Boolean(current.originalName)}
                onChange={(event) => update(current.key, { increment: Number(event.target.value.replace(/[^\d]/g, "")) || 1 })}
              />
            </Property>
            <Property label="Identity Seed">
              <input
                value={current.identity ? String(current.seed || 1) : ""}
                disabled={busy || !current.identity || Boolean(current.originalName)}
                onChange={(event) => update(current.key, { seed: Number(event.target.value.replace(/[^\d]/g, "")) || 1 })}
              />
            </Property>
            </details>
          </>
        ) : null}
      </div></>}
      </fieldset>
      {paste != null && <div className="overlay front" onKeyDown={e => {
        e.stopPropagation(); if (e.key === "Escape") setPaste(null);
      }}>
        <div role="dialog" aria-label="Paste columns" className="dialog" style={{ width: "min(680px, 94vw)" }}>
          <div className="dialog-title">Append columns · {paste ? imported.length : 0} rows</div>
          <div className="dialog-body">
            <label>Paste tab-separated Name, Type, Nullable (Yes/No)
              <textarea autoFocus value={paste} rows={5} style={{width:"100%"}} onChange={e => setPaste(e.target.value)} />
            </label>
            <div style={{maxHeight:"35vh",overflow:"auto"}}>
              {paste && imported.map((r,i) => <div key={i}>{i+1}. {r.name} · {formatColumnType(r)} · {r.nullable ? "NULL" : "NOT NULL"} <span className="td-invalid">{r.error}</span></div>)}
            </div>
          </div>
          <div className="dialog-actions">
            <button onClick={() => setPaste(null)}>Cancel</button>
            <button disabled={!paste || imported.some(r => r.error)} onClick={() => {
              const added = imported.map(({error: _, ...r}) => ({...blankRow(r.dataType), ...r}));
              setRows([...rows, ...added]); setSelected(added[0].key);
              setPaste(null); focusRow(added[0].key);
            }}>Append columns</button>
          </div>
        </div>
      </div>}
      <div className="td-status" role="status">
        {errors.some(Boolean) && <span className="td-invalid">{errors.filter(Boolean).length} errors</span>}
        <span>{rows.filter((row) => row.name.trim()).length} columns</span>
        <span>{current?.name ? `${current.name} · ${formatColumnType(current)}` : "Enter a column name in the last row to add a column."}</span>
        <span>Drag row selectors to reorder · Ctrl+S to save</span>
      </div>
      {steps.length > 0 && <details open={needsReload} style={{ maxHeight: 150, overflow: "auto", flexShrink: 0 }}>
        <summary>{steps.filter(s => s.startsWith("Applied:")).length} / {steps.length} steps applied</summary>
        <pre style={{ whiteSpace: "pre-wrap", userSelect: "text" }}>{steps.join("\n")}</pre>
      </details>}
      {needsReload && <button disabled={busy} onClick={() => void reloadAfterFailure()}>Reload server definition before retrying</button>}
      {error ? <p className="dialog-error td-save-error" role="alert">{error}</p> : null}
      </div>

      </div>
      {preview ? (
        <div className="overlay" onKeyDown={event => {
          if (event.key === "Escape") { event.stopPropagation(); preview.decide(false); }
        }}>
          <div className="dialog" role="dialog" aria-modal="true" aria-label="Review SQL" style={{ width: "min(760px, 90vw)" }}>
            <div className="dialog-title">Review SQL &middot; {props.database} / {schema}.{tableName}</div>
            <div className="dialog-body">
              {preview.changes.map((change, index) => <div key={index} style={{ color:
                change.startsWith("Add") ? "#218844" : change.startsWith("Remove") ? "#d44848" :
                change.startsWith("Relationships") ? "#3282cc" : "#c47812" }}>{change}</div>)}
              {preview.risky && <p role="alert" className="dialog-error">Potential data loss: rebuild, removal or narrowing conversion. Verify backups before applying.</p>}
              <pre style={{ maxHeight: "50vh", overflow: "auto", userSelect: "text" }}>{preview.sql}</pre>
            </div>
            <div className="dialog-actions">
              <button type="button" autoFocus onClick={() => preview.decide(false)}>Cancel</button>
              <button type="button" className="default" onClick={() => preview.decide(true)}>Apply changes</button>
            </div>
          </div>
        </div>
      ) : naming ? (
        <div className="overlay" onMouseDown={() => setNaming(false)}>
          <form
            className="dialog small"
            onMouseDown={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              void save(true);
            }}
          >
            <div className="dialog-title">Choose Name</div>
            <div className="dialog-body">
              <p>Enter a name for the table.</p>
              {props.engine === "mysql" ? null : (
                <div className="field">
                  <label>Schema</label>
                  <input value={schema} onChange={(event) => setSchema(event.target.value)} />
                </div>
              )}
              <div className="field">
                <label>Table</label>
                <input value={tableName} autoFocus onChange={(event) => setTableName(event.target.value)} />
              </div>
              {error ? <p className="dialog-error">{error}</p> : null}
            </div>
            <div className="dialog-actions">
              <button type="button" onClick={() => setNaming(false)} disabled={busy}>
                Cancel
              </button>
              <button className="default" type="submit" disabled={busy}>
                OK
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}

function blankRow(dataType: string): Row {
  return {
    key: nextKey(),
    name: "",
    originalName: "",
    dataType,
    length: sizedType(dataType) ? 50 : 0,
    precision: 18,
    scale: 0,
    nullable: true,
    primaryKey: false,
    identity: false,
    seed: 1,
    increment: 1,
    defaultValue: "",
    comment: "",
  };
}

function fromInfo(name: string, dataType: string, nullable: boolean, primaryKey: boolean, fallback: string): Row {
  const parsed = parseColumnType(dataType);
  return {
    key: nextKey(),
    name,
    originalName: name,
    dataType: parsed.dataType || fallback,
    length: parsed.length,
    precision: parsed.precision,
    scale: parsed.scale,
    nullable: primaryKey ? false : nullable,
    primaryKey,
    identity: false,
    seed: 1,
    increment: 1,
    defaultValue: "",
    comment: "",
  };
}

function nextKey(): string {
  return crypto.randomUUID();
}

function Property(props: { label: string; children: ReactNode }) {
  return (
    <div className="td-prop">
      <span>{props.label}</span>
      <div className="td-value">{props.children}</div>
    </div>
  );
}

function KeyIcon() {
  return (
    <svg className="td-key" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <g fill="none" stroke="#b87900" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="5.2" cy="5.4" r="2.4" fill="#ffd86a" />
        <path d="M7.3 7.1 12.8 12.6v1.2h-1.3l-.7-.8v-1h-1v-1l-.8-.8" fill="#ffd86a" />
        <path d="M10.1 10.3h1.2" />
      </g>
      <circle cx="5.2" cy="5.4" r="0.9" fill="#b87900" />
    </svg>
  );
}

function draftOf(row: Row): ColumnDraft {
  return {
    name: row.name,
    originalName: row.originalName,
    dataType: row.dataType,
    length: row.length,
    precision: row.precision,
    scale: row.scale,
    nullable: row.nullable,
    primaryKey: row.primaryKey,
    identity: row.identity,
    seed: row.seed,
    increment: row.increment,
    defaultValue: row.defaultValue,
    comment: row.comment,
  };
}

function pkList(columns: Array<Pick<ColumnDraft, "name" | "primaryKey">>): string {
  return columns
    .filter((column) => column.primaryKey)
    .map((column) => column.name.toLowerCase())
    .join("\0");
}

async function readCatalog(connectionId: string, database: string, sql: string): Promise<Array<Array<string | null>>> {
  const response = await executeSql(connectionId, database, sql, 5000);
  const failed = response.messages.find((message) => message.level === "error");
  if (failed) throw new Error(failed.text);
  const set = response.resultSets.find((item) => item.rows.length > 0) ?? response.resultSets[0];
  return set?.rows ?? [];
}

function indexRow(index: IndexDraft): IndexRow {
  return { ...index, key: nextKey() };
}

function relationRow(relation: RelationDraft): RelationRow {
  return { ...relation, key: nextKey() };
}

function indexDraft(index: IndexRow): IndexDraft {
  return { name: index.name, originalName: index.originalName, unique: index.unique, kind: index.kind, columns: index.columns };
}

function relationDraft(relation: RelationRow): RelationDraft {
  return {
    name: relation.name,
    originalName: relation.originalName,
    columns: relation.columns,
    refSchema: relation.refSchema,
    refTable: relation.refTable,
    refColumns: relation.refColumns,
    onDelete: relation.onDelete,
    onUpdate: relation.onUpdate,
  };
}

function freshName(prefix: string, table: string, used: string[]): string {
  const base = `${prefix}_${(table || "Table").replace(/[^\w]/g, "_")}`.slice(0, 50);
  const names = new Set(used.map((name) => name.toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  let index = 2;
  while (names.has(`${base}_${index}`.toLowerCase())) index += 1;
  return `${base}_${index}`;
}

function indexOptions(engine: EngineKind, current: string): string[] {
  const kinds = indexKinds(engine);
  return kinds.includes(current) ? kinds : [current, ...kinds];
}

function actionOptions(engine: EngineKind, current: string): string[] {
  const actions = relationActions(engine);
  return actions.includes(current) ? actions : [current, ...actions];
}

function tableValue(schema: string, name: string): string {
  if (!name) return "";
  return `${schema}\0${name}`;
}

function relationTables(tables: DbObject[], relation: RelationRow): DbObject[] {
  if (!relation.refTable || tables.some((table) => table.schema === relation.refSchema && table.name === relation.refTable)) return tables;
  return [{ schema: relation.refSchema, name: relation.refTable, kind: "table" }, ...tables];
}

function ColumnPicker(props: { columns: string[]; selected: string[]; onChange: (columns: string[]) => void }) {
  const available = props.columns.filter((column) => !props.selected.some((item) => item.toLowerCase() === column.toLowerCase()));
  function move(index: number, delta: number) {
    const next = props.selected.slice();
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item);
    props.onChange(next);
  }
  return (
    <div className="td-chips">
      {props.selected.map((column, index) => (
        <span key={`${column}-${index}`} className="td-chip">
          <span>{column}</span>
          <button type="button" title="Move up" onClick={() => move(index, -1)}>↑</button>
          <button type="button" title="Move down" onClick={() => move(index, 1)}>↓</button>
          <button type="button" title="Remove" onClick={() => props.onChange(props.selected.filter((_, item) => item !== index))}>×</button>
        </span>
      ))}
      <select
        aria-label="Add column"
        value=""
        onChange={(event) => {
          if (event.target.value) props.onChange([...props.selected, event.target.value]);
        }}
      >
        <option value="">Add column</option>
        {available.map((column) => (
          <option key={column} value={column}>
            {column}
          </option>
        ))}
      </select>
    </div>
  );
}

function DesignList(props: {
  empty: string;
  addLabel: string;
  selected: string;
  rows: Array<{ key: string; title: string; detail: string }>;
  onAdd: () => void;
  onSelect: (key: string) => void;
  onDelete: () => void;
  children: ReactNode;
}) {
  return (
    <div className="td-editor">
      <div className="td-editor-bar">
        <button type="button" onClick={props.onAdd}>
          <InsertIcon />
          {props.addLabel}
        </button>
        <button type="button" disabled={!props.selected} onClick={props.onDelete}>
          <DeleteIcon />
          Delete
        </button>
      </div>
      {props.rows.length === 0 ? <div className="td-empty">{props.empty}</div> : null}
      {props.rows.length > 0 ? (
        <table className="td-mini">
          <tbody>
            {props.rows.map((row) => (
              <tr key={row.key} className={row.key === props.selected ? "selected" : ""} onMouseDown={() => props.onSelect(row.key)}>
                <td>{row.title}</td>
                <td>{row.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {props.children}
    </div>
  );
}

function designSnapshot(columns: ColumnDraft[], indexes: IndexDraft[], relations: RelationDraft[]): string {
  return JSON.stringify([columns, indexes, relations].map((items) => items.map((item) => ({ ...item, originalName: "" }))));
}
