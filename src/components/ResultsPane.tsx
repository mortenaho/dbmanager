import { useRowHeight } from "../theme";
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { hasPrimaryMod, isLetterKey } from "../keyboard";
import type { EngineKind, QueryMessage, ResultSet } from "../types";
import { copyText, inferType, localRows, selectionStats, type CopyFormat, type Mapping, type Picked } from "../sql/resultGrid";
import { uniqueKeys } from "../export";
import { CellViewer } from "./CellViewer";
import { CopyIcon, CopyPlainIcon, ExcelIcon, JsonIcon, MessagesIcon, ResultsIcon, SelectAllIcon } from "./Icons";

type Props = {
  resultSets: ResultSet[];
  messages: QueryMessage[];
  activePane: "results" | "messages";
  running?: boolean;
  elapsedMs?: number | null;
  onCancel?: () => void;
  onPane: (pane: "results" | "messages") => void;
  onExport: (format: "xlsx" | "json", index?: number) => void;
  engine?: EngineKind;
  captions?: string[];
};

type CellPos = { row: number; col: number };
type Selection =
  | { mode: "cells"; anchor: CellPos; focus: CellPos }
  | { mode: "sparse"; cells: Map<number, Set<number>>; focus: CellPos }
  | { mode: "rows"; anchor: number; rows: number[] }
  | { mode: "columns"; anchor: number; cols: number[] };
type DragKind = "cells" | "rows" | "columns";



export function ResultsPane({
  resultSets,
  messages,
  activePane,
  running = false,
  elapsedMs = null,
  onCancel,
  onPane,
  onExport,
  captions,
  engine,
}: Props) {
  const [scope, setScope] = useState("all");
  useEffect(() => setScope("all"), [resultSets]);
  const selectedGrid = scope === "all" ? undefined : Number(scope);
  const grids = resultSets.filter((set) => set.columns.length > 0);
  const writes = resultSets.filter((set) => set.columns.length === 0);
  const hasError = messages.some((message) => message.level === "error");
  const hasWarn = !hasError && messages.some((message) => message.level === "warn");

  return (
    <div className="results">
      <div className="result-tabs">
        <button className={activePane === "results" ? "active" : ""} onClick={() => onPane("results")}>
          <ResultsIcon />
          Results
        </button>
        <button
          className={`${activePane === "messages" ? "active" : ""} ${hasError ? "has-error" : ""} ${hasWarn ? "has-warn" : ""}`}
          onClick={() => onPane("messages")}
        >
          <MessagesIcon />
          Messages
        </button>
        <span className="spacer" />
        {grids.length > 1 && <select aria-label="Export scope" value={scope} onChange={e => setScope(e.target.value)}>
          <option value="all">All results</option>
          {grids.map((_,i) => <option value={i} key={i}>{captions?.[i] || "Result " + (i + 1)}</option>)}
        </select>}
        <button className="export" type="button" disabled={grids.length === 0 || running} onClick={() => onExport("xlsx", selectedGrid)}>
          <ExcelIcon />
          Excel
        </button>
        <button className="export" type="button" disabled={grids.length === 0 || running} onClick={() => onExport("json", selectedGrid)}>
          <JsonIcon />
          JSON
        </button>
      </div>
      <div className="result-body">
        {running ? (
          <div className="executing-panel" role="status" aria-live="polite">
            <div className="executing-spinner" aria-hidden="true" />
            <div className="executing-copy">
              <strong>Executing...</strong>
              <span>{elapsedMs != null ? `${elapsedMs.toLocaleString()} ms` : "Starting"}</span>
            </div>
            {onCancel ? (
              <button className="executing-cancel" type="button" onClick={onCancel}>
                Cancel
              </button>
            ) : null}
          </div>
        ) : activePane === "messages" ? (
          <div className="messages">
            {messages.length === 0 ? <div className="empty-results">No messages.</div> : null}
            {messages.map((message, index) => (
              <div key={index} className={`msg ${message.level}`}>
                {message.text}
              </div>
            ))}
          </div>
        ) : grids.length === 0 ? (
          <div className="messages">
            {messages.length === 0 ? (
              <div className="empty-results">The statement did not return a result set.</div>
            ) : (
              messages.map((message, index) => (
                <div key={index} className={`msg ${message.level}`}>
                  {message.text}
                </div>
              ))
            )}
          </div>
        ) : (
          <>
            {writes.map((set, index) => (
              <div key={`affected-${index}`} className="affected">
                {affectedText(set.rowsAffected)}
              </div>
            ))}
            {grids.map((set, index) => (
              <ResultGrid
                key={index}
                source={set}
                engine={engine}
                index={index}
                total={grids.length}
                caption={captions?.[index]}
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
}

function ResultGrid({
  source, engine,
  index,
  total,
  caption,
}: {
  source: ResultSet;
  engine?: EngineKind;
  index: number;
  total: number;
  caption?: string;
}) {
  const ROW_HEIGHT = useRowHeight();
  const [sort, setSort] = useState<{ col: number; dir: number } | null>(null);
  const [filters, setFilters] = useState<Record<number,string>>({});
  const [showFilters, setShowFilters] = useState(false);
  const [frozen, setFrozen] = useState(false);
  const [viewer, setViewer] = useState<CellPos | null>(null);
  const [mapping, setMapping] = useState<(Mapping & { format: "INSERT" | "C# Object" }) | null>(null);
  const [mappingError, setMappingError] = useState("");
  const set = useMemo(() => ({ ...source, rows: localRows(source, filters, sort) }), [source, filters, sort]);
  const widths = useMemo(() => measure(source), [source]);
  function reset() {
    setFilters({}); setSort(null); setFrozen(false); setShowFilters(false);
    if (bodyRef.current) bodyRef.current.scrollLeft = 0;
  }
  useEffect(() => { reset(); setViewer(null); setMapping(null); }, [source]);
  const width = 46 + widths.reduce((sum, item) => sum + item, 0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(200);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [note, setNote] = useState("");
  const drag = useRef<DragKind | null>(null);
  const pointer = useRef({ x: 0, y: 0 });
  const rowHeightRef = useRef(ROW_HEIGHT);
  rowHeightRef.current = ROW_HEIGHT;
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;
  const widthsRef = useRef(widths);
  const selectionRef = useRef(selection);
  const rowCountRef = useRef(set.rows.length);
  const noteTimer = useRef(0);
  widthsRef.current = widths;
  selectionRef.current = selection;
  rowCountRef.current = set.rows.length;

  useEffect(() => {
    const node = bodyRef.current;
    if (!node) return;
    const observer = new ResizeObserver(() => setViewport(node.clientHeight));
    observer.observe(node);
    setViewport(node.clientHeight);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    setScrollTop(0);
    setSelection(null);
    setMenu(null);
    setNote("");
  }, [set]);

  useEffect(() => {
    function paint() {
      const kind = drag.current;
      const body = bodyRef.current;
      if (!kind || !body) return;
      const hit = hitBody(body, pointer.current.x, pointer.current.y, widthsRef.current, rowCountRef.current, frozenRef.current, rowHeightRef.current);
      const col = hit.col < 0 ? 0 : hit.col;
      if (kind === "columns") {
        setSelection((current) => {
          if (!current || current.mode !== "columns") return current;
          return { mode: "columns", anchor: current.anchor, cols: inclusive(current.anchor, col) };
        });
        return;
      }
      if (kind === "rows") {
        setSelection((current) => {
          if (!current || current.mode !== "rows") return current;
          return { mode: "rows", anchor: current.anchor, rows: inclusive(current.anchor, hit.row) };
        });
        return;
      }
      setSelection((current) => {
        if (!current || current.mode !== "cells") return current;
        return { ...current, focus: { row: hit.row, col } };
      });
    }

    function onMove(event: MouseEvent) {
      pointer.current = { x: event.clientX, y: event.clientY };
      paint();
    }
    function onUp() {
      drag.current = null;
    }
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    const timer = window.setInterval(() => {
      const body = bodyRef.current;
      if (!body || !drag.current || drag.current === "columns") return;
      const rect = body.getBoundingClientRect();
      const y = pointer.current.y;
      if (y < rect.top + 28) body.scrollTop -= 18;
      else if (y > rect.bottom - 28) body.scrollTop += 18;
      else return;
      paint();
    }, 40);
    return () => {
      drag.current = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!menu) return;
    function close(event: MouseEvent) {
      const target = event.target;
      if (target instanceof Element && target.closest(".context-menu")) return;
      setMenu(null);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setMenu(null);
    }
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 4);
  const count = Math.ceil(viewport / ROW_HEIGHT) + 8;
  const visible = set.rows.slice(start, start + count);
  const rowSet = selection?.mode === "rows" ? new Set(selection.rows) : null;
  const colSet = selection?.mode === "columns" ? new Set(selection.cols) : null;
  const cellRange =
    selection?.mode === "cells"
      ? {
          r1: Math.min(selection.anchor.row, selection.focus.row),
          r2: Math.max(selection.anchor.row, selection.focus.row),
          c1: Math.min(selection.anchor.col, selection.focus.col),
          c2: Math.max(selection.anchor.col, selection.focus.col),
        }
      : null;

  function cellSelected(row: number, col: number) {
    if (selection?.mode === "sparse") return selection.cells.get(row)?.has(col) ?? false;
    if (rowSet) return rowSet.has(row);
    if (colSet) return colSet.has(col);
    if (!cellRange) return false;
    return row >= cellRange.r1 && row <= cellRange.r2 && col >= cellRange.c1 && col <= cellRange.c2;
  }

  function headerSelected(col: number) {
    if (colSet?.has(col)) return true;
    return Boolean(
      cellRange &&
        set.rows.length > 0 &&
        cellRange.r1 === 0 &&
        cellRange.r2 === set.rows.length - 1 &&
        col >= cellRange.c1 &&
        col <= cellRange.c2,
    );
  }

  function rowHeaderSelected(row: number) {
    if (rowSet?.has(row)) return true;
    return Boolean(
      cellRange &&
        set.columns.length > 0 &&
        cellRange.c1 === 0 &&
        cellRange.c2 === set.columns.length - 1 &&
        row >= cellRange.r1 &&
        row <= cellRange.r2,
    );
  }

  function focusGrid() {
    bodyRef.current?.focus();
  }

  function onCellDown(row: number, col: number, event: ReactMouseEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    focusGrid();
    setMenu(null);
    pointer.current = { x: event.clientX, y: event.clientY };
    const current = selectionRef.current;
    if ((event.ctrlKey || event.metaKey) && current) {
      const picked = pickedCells(set, current);
      const cells = picked.sparse ? new Map(picked.sparse) : new Map(picked.rows.map(r => [r, new Set(picked.cols)]));
      const cols = new Set(cells.get(row));
      if (cols.has(col)) cols.delete(col); else cols.add(col);
      if (cols.size) cells.set(row, cols); else cells.delete(row);
      setSelection(cells.size ? { mode: "sparse", cells, focus: { row, col } } : null);
      return;
    }
    if (event.shiftKey && current?.mode === "cells") {
      setSelection({ mode: "cells", anchor: current.anchor, focus: { row, col } });
    } else {
      setSelection({ mode: "cells", anchor: { row, col }, focus: { row, col } });
    }
    drag.current = "cells";
  }

  function onRowDown(row: number, event: ReactMouseEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    focusGrid();
    setMenu(null);
    pointer.current = { x: event.clientX, y: event.clientY };
    const current = selectionRef.current;
    if (event.shiftKey && current?.mode === "rows") {
      setSelection({ mode: "rows", anchor: current.anchor, rows: inclusive(current.anchor, row) });
    } else if (event.ctrlKey || event.metaKey) {
      const rows = current?.mode === "rows" ? current.rows : [];
      const next = rows.includes(row) ? rows.filter((item) => item !== row) : [...rows, row];
      setSelection({ mode: "rows", anchor: row, rows: next.length > 0 ? next : [row] });
      return;
    } else {
      setSelection({ mode: "rows", anchor: row, rows: [row] });
    }
    drag.current = "rows";
  }

  function onColumnDown(col: number, event: ReactMouseEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    focusGrid();
    setMenu(null);
    pointer.current = { x: event.clientX, y: event.clientY };
    const current = selectionRef.current;
    if (event.shiftKey && current?.mode === "columns") {
      setSelection({ mode: "columns", anchor: current.anchor, cols: inclusive(current.anchor, col) });
    } else if (event.ctrlKey || event.metaKey) {
      const cols = current?.mode === "columns" ? current.cols : [];
      const next = cols.includes(col) ? cols.filter((item) => item !== col) : [...cols, col];
      setSelection({ mode: "columns", anchor: col, cols: next.length > 0 ? next : [col] });
      return;
    } else {
      setSelection({ mode: "columns", anchor: col, cols: [col] });
    }
    drag.current = "columns";
  }

  function selectAll() {
    if (set.columns.length === 0) return;
    focusGrid();
    if (set.rows.length === 0) {
      setSelection({ mode: "columns", anchor: 0, cols: inclusive(0, set.columns.length - 1) });
      return;
    }
    setSelection({
      mode: "cells",
      anchor: { row: 0, col: 0 },
      focus: { row: set.rows.length - 1, col: set.columns.length - 1 },
    });
  }

  function openMenu(x: number, y: number) {
    setMenu({
      x: Math.max(8, Math.min(x, window.innerWidth - 248)),
      y: Math.max(8, Math.min(y, window.innerHeight - 355)),
    });
  }

  function onCellMenu(row: number, col: number, event: ReactMouseEvent) {
    event.preventDefault();
    focusGrid();
    if (!cellSelected(row, col)) setSelection({ mode: "cells", anchor: { row, col }, focus: { row, col } });
    openMenu(event.clientX, event.clientY);
  }

  function onRowMenu(row: number, event: ReactMouseEvent) {
    event.preventDefault();
    focusGrid();
    const current = selectionRef.current;
    if (!(current?.mode === "rows" && current.rows.includes(row))) {
      setSelection({ mode: "rows", anchor: row, rows: [row] });
    }
    openMenu(event.clientX, event.clientY);
  }

  function onColumnMenu(col: number, event: ReactMouseEvent) {
    event.preventDefault();
    focusGrid();
    const current = selectionRef.current;
    if (!(current?.mode === "columns" && current.cols.includes(col))) {
      setSelection({ mode: "columns", anchor: col, cols: [col] });
    }
    openMenu(event.clientX, event.clientY);
  }

  function reveal(row: number) {
    const body = bodyRef.current;
    if (!body) return;
    const top = row * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (top < body.scrollTop) body.scrollTop = top;
    else if (bottom > body.scrollTop + body.clientHeight) body.scrollTop = bottom - body.clientHeight;
  }

  function moveFocus(key: string, extend: boolean) {
    const rowCount = set.rows.length;
    const colCount = set.columns.length;
    if (rowCount === 0 || colCount === 0) return;
    const current = selectionRef.current;
    let row = 0;
    let col = 0;
    let anchor: CellPos = { row: 0, col: 0 };
    if (current?.mode === "cells") {
      row = current.focus.row;
      col = current.focus.col;
      anchor = current.anchor;
    } else if (current?.mode === "sparse") {
      anchor = current.focus; row = anchor.row; col = anchor.col;
    } else if (current?.mode === "rows") {
      const last = current.rows[current.rows.length - 1] ?? current.anchor;
      row = last;
      anchor = { row: current.anchor, col: 0 };
    } else if (current?.mode === "columns") {
      const last = current.cols[current.cols.length - 1] ?? current.anchor;
      col = last;
      anchor = { row: 0, col: current.anchor };
    }
    const page = Math.max(1, Math.floor(viewport / ROW_HEIGHT) - 1);
    if (key === "ArrowUp") row -= 1;
    else if (key === "ArrowDown") row += 1;
    else if (key === "ArrowLeft") col -= 1;
    else if (key === "ArrowRight") col += 1;
    else if (key === "PageUp") row -= page;
    else if (key === "PageDown") row += page;
    else if (key === "Home") col = 0;
    else if (key === "End") col = colCount - 1;
    row = clamp(row, 0, rowCount - 1);
    col = clamp(col, 0, colCount - 1);
    const focus = { row, col };
    setSelection({ mode: "cells", anchor: extend ? anchor : focus, focus });
    reveal(row);
  }

  const picked = useMemo(() => selection ? pickedCells(set, selection) : null, [set, selection]);
  const stats = useMemo(() => picked && selectionStats(set, picked), [picked, set]);
  async function copySelection(format: CopyFormat, confirmed?: Mapping) {
    if (!picked || !picked.cols.length) return;
    setMenu(null);
    if ((format === "INSERT" || format === "C# Object") && !confirmed) {
      const names = uniqueKeys(picked.cols.map(c => set.columns[c]));
      setMappingError("");
      setMapping({ format, engine: engine ?? "postgres", table: "", schema: "", names,
        nullable: picked.cols.map(c => picked.rows.some(r => (!picked.sparse || picked.sparse.get(r)?.has(c)) && set.rows[r][c] === null)),
        types: picked.cols.map(c => inferType(picked.rows.filter(r => !picked.sparse || picked.sparse.get(r)?.has(c)).map(r => set.rows[r][c]))) });
      return;
    }
    try {
      const text = copyText(set, picked, format, confirmed);
      await navigator.clipboard.writeText(text);
      setMapping(null);
      setNote("Copied " + picked.rows.length + " rows · " + format);
      window.clearTimeout(noteTimer.current);
      noteTimer.current = window.setTimeout(() => setNote(""), 2200);
    } catch (reason) {
      if (confirmed) setMappingError(String(reason)); else setNote("Could not copy: " + String(reason));
    }
  }


  return (
    <div className={"grid-block" + (frozen ? " frozen" : "")}>
      <div className="grid-caption result-tools">
        <strong>{caption ?? "Result " + (index + 1)}{total > 1 ? " / " + total : ""}</strong>
        <span>{set.truncated ? "Partial · local only" : "Local"}</span>
        <button aria-pressed={showFilters} onClick={() => setShowFilters(!showFilters)}>Filter{Object.values(filters).filter(Boolean).length ? " (" + Object.values(filters).filter(Boolean).length + ")" : ""}</button>
        <button aria-pressed={frozen} onClick={() => setFrozen(!frozen)}>Freeze first</button>
        <button onClick={reset}>Reset</button>
      </div>
      <div className="grid">
        <div className="grid-head" ref={headRef}>
          <div className="grid-row head" style={{ width }}>
            <div className="grid-gutter" title="Select all" onMouseDown={(event) => event.preventDefault()} onClick={selectAll} />
            {set.columns.map((column, columnIndex) => (
              <div
                key={`${column}-${columnIndex}`}
                className={`grid-cell ${headerSelected(columnIndex) ? "selected" : ""}`}
                style={{ width: widths[columnIndex] }}
                title={column + " · Click to sort, Ctrl/Shift to select columns"}
                onMouseDown={(event) => { if (event.ctrlKey || event.metaKey || event.shiftKey) onColumnDown(columnIndex,event); }}
                onClick={event => {
                  if (!event.ctrlKey && !event.metaKey && !event.shiftKey)
                    setSort({col: columnIndex, dir: sort?.col === columnIndex ? -sort.dir : 1});
                }}
                onContextMenu={(event) => onColumnMenu(columnIndex, event)}
              >
                {sort?.col === columnIndex ? sort.dir === 1 ? "↑ " : "↓ " : ""}{column}
              </div>
            ))}
          </div>
          {showFilters && <div className="grid-row result-filters" style={{width}}>
            <div className="grid-gutter" />
            {set.columns.map((name,i) => <input key={i} style={{width:widths[i]}} aria-label={"Filter " + name}
              placeholder="Contains…" value={filters[i] ?? ""} onChange={e => setFilters({...filters,[i]:e.target.value})} />)}
          </div>}
        </div>
        <div
          className="grid-body"
          ref={bodyRef}
          tabIndex={0}
          onScroll={(event) => {
            setScrollTop(event.currentTarget.scrollTop);
            if (headRef.current) headRef.current.scrollLeft = event.currentTarget.scrollLeft;
            setMenu(null);
          }}
          onKeyDown={(event) => {
            if (hasPrimaryMod(event) && isLetterKey(event, "a")) {
              event.preventDefault();
              event.stopPropagation();
              selectAll();
              return;
            }
            if (hasPrimaryMod(event) && isLetterKey(event, "c")) {
              event.preventDefault();
              event.stopPropagation();
              void copySelection(event.shiftKey ? "Plain" : "Headers");
              return;
            }
            if (event.key === "Escape") {
              setMenu(null);
              return;
            }
            if (
              event.key === "ArrowUp" ||
              event.key === "ArrowDown" ||
              event.key === "ArrowLeft" ||
              event.key === "ArrowRight" ||
              event.key === "Home" ||
              event.key === "End" ||
              event.key === "PageUp" ||
              event.key === "PageDown"
            ) {
              event.preventDefault();
              event.stopPropagation();
              moveFocus(event.key, event.shiftKey);
            }
          }}
        >
          <div style={{ height: set.rows.length * ROW_HEIGHT, width, position: "relative" }}>
            <div style={{ position: "absolute", top: start * ROW_HEIGHT, left: 0, width }}>
              {visible.map((row, offset) => {
                const rowIndex = start + offset;
                const rowSelected = rowHeaderSelected(rowIndex);
                return (
                  <div key={rowIndex} className="grid-row" style={{ width }}>
                    <div
                      className={`grid-gutter ${rowSelected ? "selected" : ""}`}
                      title="Select row"
                      onMouseDown={(event) => onRowDown(rowIndex, event)}
                      onContextMenu={(event) => onRowMenu(rowIndex, event)}
                    >
                      {rowIndex + 1}
                    </div>
                    {row.map((value, columnIndex) => {
                      const selected = cellSelected(rowIndex, columnIndex);
                      const active =
                        selection?.mode === "cells" &&
                        selection.focus.row === rowIndex &&
                        selection.focus.col === columnIndex;
                      return (
                        <div
                          key={columnIndex}
                          className={`grid-cell ${value === null ? "null" : ""} ${selected ? "selected" : ""} ${active ? "active" : ""}`}
                          style={{ width: widths[columnIndex] }}
                          title={value === null ? "SQL NULL" : value === "" ? "Empty string" : value.slice(0,250)}
                          onDoubleClick={() => setViewer({row: rowIndex, col: columnIndex})}
                          onMouseDown={(event) => onCellDown(rowIndex, columnIndex, event)}
                          onContextMenu={(event) => onCellMenu(rowIndex, columnIndex, event)}
                        >
                          {value === null ? <em>⟨NULL⟩</em> : value === "" ? <em>⟨empty⟩</em> : value}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
      <div className="affected">
        {set.rows.length.toLocaleString()} / {source.rows.length.toLocaleString()} loaded rows{set.truncated ? " (partial)" : ""}
        {stats && <span className="result-stats">Count {stats.count} · Numbers {stats.numbers} · Sum {stats.sum} · Average {stats.average}</span>}
        {note ? <span className="copy-note">{note}</span> : null}
      </div>
      {viewer && <CellViewer column={set.columns[viewer.col]} value={set.rows[viewer.row]?.[viewer.col] ?? null} close={() => setViewer(null)} />}
      {mapping && picked && <div className="overlay front" onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") setMapping(null); }}>
        <div className="dialog result-dialog" role="dialog" aria-label="Review column mapping">
          <div className="dialog-title">Copy as {mapping.format} · {picked.rows.length} rows</div>
          <div className="dialog-body result-mapping">
            {mapping.format === "INSERT" ? <>
              <p>Confirm writable destination columns. Values are quoted as text; NULL remains SQL NULL.</p>
              <label>Dialect<select value={mapping.engine} onChange={e => setMapping({...mapping, engine:e.target.value as EngineKind})}>
                <option value="postgres">PostgreSQL</option><option value="mysql">MySQL</option><option value="mssql">SQL Server</option>
              </select></label>
              <label>Schema / database<input value={mapping.schema} onChange={e => setMapping({...mapping,schema:e.target.value})} /></label>
              <label>Table<input autoFocus value={mapping.table} onChange={e => setMapping({...mapping,table:e.target.value})} /></label>
            </> : <p>Types inferred from selected values. Confirm or change types before copying.</p>}
            {picked.cols.map((c,i) => <div key={c}>
              <span>{set.columns[c] || "Column " + (c+1)}</span>
              <input aria-label={"Target column " + (i+1)} value={mapping.names[i]}
                onChange={e => setMapping({...mapping,names:mapping.names.map((n,j) => i === j ? e.target.value : n)})} />
              {mapping.format === "C# Object" && <div><select aria-label={"Type " + (i+1)} value={mapping.types[i]}
                onChange={e => setMapping({...mapping,types:mapping.types.map((t,j) => i === j ? e.target.value : t)})}>
                {["string","long","decimal","bool","DateTime"].map(t => <option key={t}>{t}</option>)}
              </select>
                <label><input type="checkbox" checked={mapping.nullable?.[i] ?? false}
                  disabled={picked.rows.some(r => (!picked.sparse || picked.sparse.get(r)?.has(c)) && set.rows[r][c] === null)}
                  onChange={e => setMapping({...mapping, nullable:mapping.nullable?.map((v,j) => i === j ? e.target.checked : v)})} />Nullable</label>
              </div>}
            </div>)}
            {mappingError && <p role="alert" className="dialog-error">{mappingError}</p>}
          </div>
          <div className="dialog-actions"><button onClick={() => setMapping(null)}>Cancel</button>
            <button disabled={mapping.format === "INSERT" && !mapping.table.trim()} onClick={() => void copySelection(mapping.format,mapping)}>Copy</button>
          </div>
        </div>
      </div>}
      {menu ? (
        <div className="context-menu" style={{ left: menu.x, top: menu.y, maxHeight:"90vh", overflowY:"auto" }} onMouseDown={(event) => event.stopPropagation()}>
          <button type="button" disabled={!selection} onClick={() => void copySelection("Headers")}>
            <span className="menu-label"><span className="menu-ico"><CopyIcon /></span><span>Copy with Headers</span></span>
            <span className="hint">Ctrl+C</span>
          </button>
          <button type="button" disabled={!selection} onClick={() => void copySelection("Plain")}>
            <span className="menu-label"><span className="menu-ico"><CopyPlainIcon /></span><span>Copy without Headers</span></span>
            <span className="hint">Ctrl+Shift+C</span>
          </button>
          {(["INSERT","JSON","CSV","Markdown","C# Object"] as const).map(format =>
            <button type="button" key={format} disabled={!selection} onClick={() => void copySelection(format)}>Copy as {format}</button>)}
          <div className="menu-sep" />
          <button type="button" onClick={() => { setMenu(null); selectAll(); }}>
            <span className="menu-label"><span className="menu-ico"><SelectAllIcon /></span><span>Select All</span></span>
            <span className="hint">Ctrl+A</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

function affectedText(count: number): string {
  const noun = count === 1 ? "row" : "rows";
  return `(${count.toLocaleString()} ${noun} affected)`;
}

function pickedCells(set: ResultSet, selection: Selection): Picked {
  if (selection.mode === "sparse") {
    const cols = new Set<number>();
    for (const cells of selection.cells.values()) for (const c of cells) cols.add(c);
    return { sparse: selection.cells, rows: [...selection.cells.keys()].sort((a,b) => a-b), cols: [...cols].sort((a,b) => a-b) };
  }
  if (selection.mode === "cells") {
    return {
      rows: inclusive(selection.anchor.row, selection.focus.row),
      cols: inclusive(selection.anchor.col, selection.focus.col),
    };
  }
  if (selection.mode === "rows") {
    return {
      rows: [...selection.rows].sort((a, b) => a - b),
      cols: indexRange(set.columns.length),
    };
  }
  return {
    rows: indexRange(set.rows.length),
    cols: [...selection.cols].sort((a, b) => a - b),
  };
}

function hitBody(body: HTMLDivElement, clientX: number, clientY: number, widths: number[], rowCount: number, frozen: boolean, rowHeight: number) {
  const rect = body.getBoundingClientRect();
  const y = clientY - rect.top + body.scrollTop;
  const row = clamp(Math.floor(y / rowHeight), 0, Math.max(0, rowCount - 1));
  if (frozen && clientX - rect.left < 46 + widths[0]) return { row, col: 0 };
  const x = clientX - rect.left + body.scrollLeft - 46;
  if (x < 0) return { row, col: -1 };
  let used = 0;
  for (let index = 0; index < widths.length; index += 1) {
    used += widths[index];
    if (x < used) return { row, col: index };
  }
  return { row, col: Math.max(0, widths.length - 1) };
}

function indexRange(count: number): number[] {
  if (count <= 0) return [];
  return inclusive(0, count - 1);
}

function inclusive(from: number, to: number): number[] {
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const values: number[] = [];
  for (let index = start; index <= end; index += 1) values.push(index);
  return values;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}


function measure(set: ResultSet): number[] {
  return set.columns.map((name, index) => {
    let width = Math.max(80, name.length * 8 + 28);
    for (const row of set.rows.slice(0, 40)) {
      const text = row[index] ?? "NULL";
      width = Math.max(width, Math.min(300, text.length * 7.2 + 22));
    }
    return Math.round(Math.min(340, width));
  });
}
