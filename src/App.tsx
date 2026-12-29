import { useMemo as useMaskedMemo } from "react";
import { maskResults } from "./sql/masking";
import { MaskingDialog } from "./components/MaskingDialog";
import { DocumentationDialog } from "./components/DocumentationDialog";
import { SnippetDialog } from "./components/SnippetDialog";
import { CodeGeneratorDialog } from "./components/CodeGeneratorDialog";
import { readTemplates } from "./sql/templates";
import { MonitorDialog } from "./components/MonitorDialog";
import { DataCompareDialog } from "./components/DataCompareDialog";
import { SchemaCompareDialog } from "./components/SchemaCompareDialog";
import { CommandPalette } from "./components/CommandPalette";
import { moveTab, retainedTabs, selectPane, togglePin, type Split } from "./sql/tabLayout";
import { collectDrafts, parseDrafts } from "./sql/drafts";
import { invoke } from "./loading";
import { LoadingIndicator } from "./components/LoadingIndicator";
import { invoke as exportInvoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import Editor, { type BeforeMount, type OnMount } from "@monaco-editor/react";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  connectServer,
  disconnectServer,
  executeSql,
  cancelSql,
  askSql,
  listAllColumns,
  listDatabases,
  listObjects,
  loadProfiles,
  parseSql,
  confirmHistoryDeletion,
  rollbackHistory,
  generateScript,
  logEvent,
  renameObject,
  saveProfile,
  scriptRoutine,
} from "./api";
import { hasPrimaryMod, isLetterKey } from "./keyboard";
import { AskDialog } from "./components/AskDialog";
import { ConnectDialog } from "./components/ConnectDialog";
import { DetailsPane, type DetailsTarget } from "./components/DetailsPane";
import { DiagramDesigner } from "./components/DiagramDesigner";
import { TableDesigner } from "./components/TableDesigner";
import { HelpDialog } from "./components/HelpDialog";
import { HistoryDialog } from "./components/HistoryDialog";
import {
  BackupIcon,
  CheckIcon,
  CloseAllIcon,
  CloseIcon,
  ConnectIcon,
  DesignIcon,
  DisconnectIcon,
  ExcelIcon,
  ExitIcon,
  ExplorerIcon,
  FormatIcon,
  HistoryIcon,
  InfoIcon,
  InsertIcon,
  JsonIcon,
  KeyboardIcon,
  NewQueryIcon,
  OpenIcon,
  OptionsIcon,
  PlayIcon,
  RefreshIcon,
  PlugIcon,
  MoonIcon,
  ScriptIcon,
  StopIcon,
  SunIcon,
} from "./components/Icons";
import { CreateDatabaseDialog } from "./components/CreateDatabaseDialog";
import { pinKey, profileKey, qualified, readPins, type Location as ExplorerLocation } from "./sql/explorer";
import { ObjectExplorer, type ObjectActions } from "./components/ObjectExplorer";
import { FullBackupDialog } from "./components/FullBackupDialog";
import { DropObjectDialog, type DropTarget } from "./components/DropObjectDialog";
import { AboutDialog } from "./components/AboutDialog";
import { RenameDialog } from "./components/RenameDialog";
import { ScriptDialog, type ScriptPreset } from "./components/ScriptDialog";
import { SettingsDialog } from "./components/SettingsDialog";
import { PlanDialog } from "./components/PlanDialog";
import { editorReferences, routineSignatures, type SqlCatalog } from "./sql/complete";
import { executionRange } from "./sql/statements";
import { ResultsPane } from "./components/ResultsPane";
import {
  bindModelEngine,
  emptyCatalog,
  bindEditorHistory,
  executionSql,
  formatSql,
  insertSnippet,
  defineSqlThemes,
  registerSqlEditor,
  setSqlCatalog,
  sqlSnippets,
} from "./sql/editor";
import { RowHeight, applyTheme, sqlEditorTheme, storedTheme, type ColorScheme } from "./theme";
import { SAMPLE_DBML } from "./sql/dbml";
import {
  engineLabel,
  errorText,
  objectTabTitle,
  type Connection,
  type EngineKind,
  type ConnectPayload,
  type DbObject,
  type HistoryDetail,
  type Profile,
  type QueryTab,
  type ResultSet,
} from "./types";

const SCRIPT_FILE_LIMIT = 80_000_000;

type TableDesignDoc = {
  id: string;
  dirty?: boolean;
  connectionId: string;
  engine: EngineKind;
  database: string;
  schema: string;
  name: string;
};

type RenameTarget =
  | { kind: "database"; connectionId: string; database: string }
  | { kind: "table" | "procedure"; objectKind: string; connectionId: string; database: string; schema: string; name: string };

export default function App() {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [tabs, setTabs] = useState<QueryTab[]>([]);
  const [split, setSplit] = useState<Split | null>(null);
  const tabDrag = useRef<{ id: string; x: number } | null>(null);
  const [dropTab, setDropTab] = useState<string | null>(null);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [explorerWidth, setExplorerWidth] = useState(280);
  const [resultsHeight, setResultsHeight] = useState(280);
  const [showExplorer, setShowExplorer] = useState(true);
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectSelection, setConnectSelection] = useState<string | null | undefined>(undefined);
  const [connectError, setConnectError] = useState("");
  const [recent, setRecent] = useState<Profile[]>([]);
  const pendingConnect = useRef<AbortController | null>(null);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [dataCompare, setDataCompare] = useState(false);
  const [templates, setTemplates] = useState(readTemplates);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [maskOpen, setMaskOpen] = useState(false);
  const [maskNames, setMaskNames] = useState<string[] | null>(null);
  const [maskError, setMaskError] = useState("");
  const masking = maskNames === null || maskNames.length > 0;
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const names: string[] = "__TAURI_INTERNALS__" in window
          ? await invoke<string[]>("masking_columns")
          : JSON.parse(localStorage.getItem("dbmanager.masking") ?? "[]");
        if (!Array.isArray(names) || names.some(n => typeof n !== "string")) throw new Error("Invalid masking settings.");
        if (alive) setMaskNames(names);
      } catch (reason) { if (alive) setMaskError(errorText(reason)); }
    };
    void load();
    return () => { alive = false; };
  }, []);
  async function saveMask(names: string[]) {
    if (exportControl.current) throw new Error("Finish the current export first.");
    if ("__TAURI_INTERNALS__" in window) await invoke("masking_columns", { names });
    else localStorage.setItem("dbmanager.masking", JSON.stringify(names));
    setMaskNames(names);
    setMaskError("");
    setHistoryVersion(n => n + 1);
  }
  const [docsOpen, setDocsOpen] = useState(false);
  const [generatorOpen, setGeneratorOpen] = useState(false);
  const [monitor, setMonitor] = useState<"performance" | "sessions" | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [restorePreview, setRestorePreview] = useState<{
    target: string; detail: HistoryDetail; current: ResultSet[]; decide: (apply: boolean) => void;
  } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useState<ColorScheme>(() => storedTheme());
  const [askOpen, setAskOpen] = useState(false);
  const [aiWidth, setAiWidth] = useState(360);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [menu, setMenu] = useState<string | null>(null);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [details, setDetails] = useState<DetailsTarget | null>(null);
  const [detailsActive, setDetailsActive] = useState(false);
  const [designOpen, setDesignOpen] = useState(false);
  const [designActive, setDesignActive] = useState(false);
  const [designDbml, setDesignDbml] = useState(SAMPLE_DBML);
  const [designEngine, setDesignEngine] = useState<EngineKind>("postgres");
  const [tableDesigns, setTableDesigns] = useState<TableDesignDoc[]>([]);
  const [tableDesignId, setTableDesignId] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [context, setContext] = useState<{ connectionId: string; database: string } | null>(null);
  const [fullBackupTarget, setFullBackupTarget] = useState<{ connectionId: string; database: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [rename, setRename] = useState<RenameTarget | null>(null);
  const [createDbId, setCreateDbId] = useState<string | null>(null);
  const [scriptJob, setScriptJob] = useState<{
    connectionId: string;
    database: string;
    object: DbObject | null;
    preset: ScriptPreset;
    selection?: DbObject[];
  } | null>(null);
  const exportControl = useRef<AbortController | null>(null);
  const [exportProgress, setExportProgress] = useState<{label:string; percent:number; committing?:boolean} | null>(null);
  const [plan, setPlan] = useState<{title: string; raw: string} | null>(null);
  const [definitionChoices, setDefinitionChoices] = useState<{label: string; open: () => void}[]>([]);
  const [catalogRevision, refreshCatalog] = useState(0);
  const [catalogStatus, setCatalogStatus] = useState("");
  const catalogCache = useRef(new Map<string, SqlCatalog>());
  const [explorerReload, setExplorerReload] = useState(0);
  const [welcomeOpen, setWelcomeOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [compact, setCompact] = useState(() => { try { return localStorage.getItem("compact") === "true"; } catch { return false; } });
  const [size, setSize] = useState(() => { try { return Math.min(18, Math.max(12, Number(localStorage.getItem("uiSize")) || 13)); } catch { return 13; } });
  const rowHeight = compact ? Math.max(22, size + 8) : size + 15;
  useEffect(() => {
    try {
      localStorage.setItem("compact", String(compact));
      localStorage.setItem("uiSize", String(size));
    } catch { /* Session-only appearance */ }
  }, [compact, size]);
  function openPalette() {
    previousFocus.current = document.activeElement as HTMLElement;
    setMenu(null);
    setPalette(true);
  }
  function closePalette() {
    setPalette(false);
    previousFocus.current?.focus();
  }
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [clock, setClock] = useState(0);
  const [dropActive, setDropActive] = useState(false);
  const counter = useRef(0);
  const tabsRef = useRef(tabs);
  const activeRef = useRef(activeTabId);
  const connectionsRef = useRef(connections);
  const contextRef = useRef(context);
  const detailsActiveRef = useRef(false);
  const detailsRef = useRef(details);
  const designActiveRef = useRef(false);
  const designRef = useRef(false);
  const tableDesignRef = useRef<string | null>(null);
  const editors = useRef(new Map<string, Parameters<OnMount>[0]>());
  const runTokens = useRef(new Map<string, number>());
  const openScriptFromPathRef = useRef<(path: string) => Promise<void>>(async () => undefined);
  const openScriptContentsRef = useRef<(name: string, contents: string) => void>(() => undefined);
  detailsActiveRef.current = detailsActive;
  detailsRef.current = details;
  designActiveRef.current = designActive;
  designRef.current = designOpen;
  tableDesignRef.current = tableDesignId;
  tabsRef.current = tabs;
  activeRef.current = activeTabId;
  connectionsRef.current = connections;
  contextRef.current = context;

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const visibleResults = useMaskedMemo(() => maskResults(activeTab?.resultSets ?? [], maskNames), [activeTab?.resultSets, maskNames]);
  const activeConnection = connections.find((item) => item.id === activeTab?.connectionId) ?? null;
  const unavailable = !!activeTab?.connectionId && !targetAvailable(activeTab, activeConnection);
  const detailsConnection =
    detailsActive && details
      ? connections.find((item) => item.id === details.connection.id) ?? details.connection
      : null;
  const activeTableDesign = tableDesigns.find(doc => doc.id === tableDesignId);
  const barConnection = activeTableDesign ? connections.find(c => c.id === activeTableDesign.connectionId)
    : detailsConnection ?? activeConnection;
  const barDatabase = activeTableDesign?.database ?? (detailsConnection ? details?.database ?? "" : activeTab?.database ?? "");
  const askConnection = designActive && !activeTableDesign ? null : barConnection;

  useEffect(() => {
    editors.current.get(activeTabId ?? "")?.layout();
  }, [activeTabId, resultsHeight, explorerWidth, showExplorer, askOpen, aiWidth]);

  useEffect(() => {
    loadProfiles()
      .then(setRecent)
      .catch(() => setRecent([]));
  }, []);

  useEffect(() => {
    const tab = tabs.find((item) => item.id === activeTabId);
    const connection = connections.find((item) => item.id === tab?.connectionId);
    const tableDesign = tableDesigns.find((doc) => doc.id === tableDesignId);
    const tableTitle = tableDesign ? (tableDesign.name ? objectTabTitle(tableDesign.engine, tableDesign.schema, tableDesign.name) : "New Table") : "";
    const title = tableDesign
      ? `${tableTitle} - DBCraft`
      : designActive
        ? "Database Design - DBCraft"
        : tab
          ? `${tab.title}${connection ? ` - ${connection.host}` : ""} - DBCraft`
          : "DBCraft";
    try {
      void getCurrentWindow().setTitle(title).catch(() => undefined);
    } catch {
      return;
    }
  }, [tabs, activeTabId, connections, designActive, tableDesignId, tableDesigns]);

  useEffect(() => {
    if (!tabs.some((tab) => tab.running)) return;
    const timer = window.setInterval(() => setClock(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [tabs]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (dropTarget || closePending.current || plan || definitionChoices.length) return;
      if (event.key === "Escape") {
        if (restorePreview) restorePreview.decide(false);
        else if (settingsOpen) setSettingsOpen(false);
        else if (helpOpen) setHelpOpen(false);
        else if (aboutOpen) setAboutOpen(false);
        else if (historyOpen) setHistoryOpen(false);
        else if (createDbId) setCreateDbId(null);
        else if (rename) setRename(null);
        else if (scriptJob) return;
        else if (connectOpen) cancelConnect();
        else if (tabsRef.current.some((tab) => tab.id === activeRef.current && tab.running)) {
          event.preventDefault();
          void cancelRef.current();
        }
        return;
      }
      if (document.querySelector(".overlay")) return;
      if (event.key === "F1") {
        event.preventDefault();
        setHelpOpen((open) => !open);
        return;
      }
      if (connectOpen || aboutOpen || createDbId || rename || scriptJob || historyOpen || settingsOpen || helpOpen) return;
      const typing = event.target instanceof HTMLElement && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA");
      if ((event.altKey && (event.key === "Pause" || event.key === "Cancel" || event.code === "Pause")) || (hasPrimaryMod(event) && event.key === "Break")) {
        event.preventDefault();
        void cancelRef.current();
        return;
      }
      if (event.key === "F5" && event.ctrlKey) {
        event.preventDefault();
        void parseRef.current();
      } else if (event.key === "F5" || (hasPrimaryMod(event) && isLetterKey(event, "e"))) {
        event.preventDefault();
        void runRef.current();
      } else if (hasPrimaryMod(event) && isLetterKey(event, "n")) {
        event.preventDefault();
        newQueryRef.current();
      } else if (hasPrimaryMod(event) && isLetterKey(event, "w") && !typing) {
        event.preventDefault();
        if (tableDesignRef.current) closeTab(tableDesignRef.current);
        else if (designActiveRef.current) closeTab("design");
        else if (detailsActiveRef.current) closeTab("details");
        else if (activeRef.current) closeTab(activeRef.current);
      } else if (event.shiftKey && event.altKey && isLetterKey(event, "f")) {
        event.preventDefault();
        formatRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tabs, tableDesigns, designDbml, connectOpen, aboutOpen, helpOpen, createDbId, dropTarget, rename, scriptJob, historyOpen, settingsOpen, restorePreview, plan, definitionChoices]);

  useEffect(() => {
    const isScriptPath = (path: string) => /\.(sql|txt|pgsql|mysql|mssql)$/i.test(path);
    const normalizePath = (path: string) => {
      const trimmed = path.trim();
      if (!trimmed.toLowerCase().startsWith("file:")) return trimmed;
      try {
        return decodeURIComponent(trimmed.replace(/^file:\/\//i, "").replace(/^\/([A-Za-z]:)/, "$1"));
      } catch {
        return trimmed.replace(/^file:\/\//i, "");
      }
    };
    const tauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let html5Fallback = true;

    if (tauri) {
      void (async () => {
        try {
          const { getCurrentWebview } = await import("@tauri-apps/api/webview");
          if (disposed) return;
          unlisten = await getCurrentWebview().onDragDropEvent((event) => {
            if (event.payload.type === "enter") {
              setDropActive(event.payload.paths.some((path) => isScriptPath(normalizePath(path))));
            } else if (event.payload.type === "over") {
              setDropActive(true);
            } else if (event.payload.type === "drop") {
              setDropActive(false);
              const scripts = event.payload.paths.map(normalizePath).filter(isScriptPath);
              if (!scripts.length) {
                showNotice("Drop a .sql script to open it in a new tab.");
                return;
              }
              for (const path of scripts) void openScriptFromPathRef.current(path);
            } else if (event.payload.type === "leave") {
              setDropActive(false);
            }
          });
          // Prefer the native Tauri drop path once it is wired.
          html5Fallback = false;
        } catch {
          html5Fallback = true;
        }
      })();
    }

    const onDragOver = (event: DragEvent) => {
      if (!html5Fallback || ![...(event.dataTransfer?.types ?? [])].includes("Files")) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setDropActive(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (!html5Fallback || event.relatedTarget) return;
      setDropActive(false);
    };
    const onDrop = (event: DragEvent) => {
      if (!html5Fallback || ![...(event.dataTransfer?.types ?? [])].includes("Files")) return;
      event.preventDefault();
      setDropActive(false);
      const files = [...(event.dataTransfer?.files ?? [])].filter((file) => isScriptPath(file.name));
      if (!files.length) {
        showNotice("Drop a .sql script to open it in a new tab.");
        return;
      }
      for (const file of files) {
        void file
          .text()
          .then((contents) => openScriptContentsRef.current(file.name, contents))
          .catch((reason) => showFailure(errorText(reason)));
      }
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  function makeTab(connectionId: string | null, database: string, sql = "", title = ""): QueryTab {
    const custom = title.trim();
    if (!custom) counter.current += 1;
    return {
      id: crypto.randomUUID(),
      title: custom || `SQLQuery${counter.current}.sql`,
      sql,
      savedSql: sql,
      connectionId,
      database,
      resultSets: [],
      messages: [],
      elapsedMs: null,
      running: false,
      runStartedAt: null,
      activePane: "results",
      line: 1,
      column: 1,
    };
  }

  function chooseConnection(): { connectionId: string | null; database: string } {
    if (contextRef.current && connectionsRef.current.some((item) => item.id === contextRef.current?.connectionId)) {
      return contextRef.current;
    }
    const current = tabsRef.current.find((tab) => tab.id === activeRef.current);
    if (current?.connectionId) return { connectionId: current.connectionId, database: current.database };
    const first = connectionsRef.current[0];
    return { connectionId: first?.id ?? null, database: first?.database ?? "" };
  }

  function selectQuery(id: string) {
    setSplit(current => selectPane(current, activeRef.current, id));
    setActiveTabId(id);
  }

  function duplicateQuery(source: QueryTab) {
    const copy = makeTab(source.connectionId, source.database, source.sql, source.title.replace(/\.sql$/i, "") + " - Copy.sql");
    copy.savedSql = null;
    copy.previousTarget = source.previousTarget;
    copy.line = source.line;
    copy.column = source.column;
    setTabs(current => [...current, copy]);
    selectQuery(copy.id);
    return copy;
  }

  function splitQuery(source: QueryTab, direction: Split["direction"]) {
    if (split) {
      setSplit({ ...split, direction });
      return;
    }
    const index = tabs.indexOf(source);
    const other = tabs[index + 1] ?? tabs[index - 1] ?? duplicateQuery(source);
    setSplit({ first: source.id, second: other.id, direction });
    setActiveTabId(source.id);
  }

  function openTab(connectionId: string | null, database: string, sql = "", title = "", filePath?: string) {
    const tab = makeTab(connectionId, database, sql, title);
    tab.filePath = filePath;
    setTabs((current) => [...current, tab]);
    selectQuery(tab.id);
    setDetailsActive(false);
    setDesignActive(false);
    setTableDesignId(null);
    setMenu(null);
  }

  function openTableDesign(connectionId: string, database: string, schema: string, name: string) {
    const engine = connectionsRef.current.find((item) => item.id === connectionId)?.engine ?? "mssql";
    const existing = name
      ? tableDesigns.find((doc) => doc.connectionId === connectionId && doc.database === database && doc.schema === schema && doc.name === name)
      : undefined;
    const id = existing?.id ?? `td:${counter.current}`;
    if (!existing) {
      counter.current += 1;
      setTableDesigns((current) => [...current, { id, connectionId, engine, database, schema, name }]);
    }
    setTableDesignId(id);
    setDesignActive(false);
    setDetailsActive(false);
    setMenu(null);
  }

  function openDesign() {
    if (!designOpen) {
      const current = tabsRef.current.find((tab) => tab.id === activeRef.current);
      const connection = connectionsRef.current.find((item) => item.id === current?.connectionId) ?? connectionsRef.current[0];
      if (connection) setDesignEngine(connection.engine);
    }
    setDesignOpen(true);
    setDesignActive(true);
    setDetailsActive(false);
    setTableDesignId(null);
    setMenu(null);
  }

  function newQuery(connectionId?: string, database?: string) {
    if (connectionId) {
      openTab(connectionId, database ?? "");
      return;
    }
    const chosen = chooseConnection();
    if (!chosen.connectionId) {
      openConnect();
      return;
    }
    openTab(chosen.connectionId, chosen.database);
  }

  const draftKey = "dbmanager.sqlDrafts.v1";
  const [autoDrafts, setAutoDrafts] = useState(false);
  const loadedDrafts = useRef(false);
  useEffect(() => {
    if (loadedDrafts.current) return;
    loadedDrafts.current = true;
    try {
      const raw = localStorage.getItem(draftKey);
      if (raw === null) return;
      const restored = parseDrafts(raw).map(d => ({
        ...makeTab(null, d.database, d.sql, d.title),
        savedSql: null, previousTarget: d.target, line: d.line, column: d.column,
      }));
      if (restored.length) {
        setTabs(current => [...restored, ...current]);
        setActiveTabId(restored[0].id);
        showNotice("Drafts restored offline. Select a connection before executing.");
      }
      setAutoDrafts(true);
    } catch {
      showFailure("Could not restore SQL drafts. Auto save is disabled.");
    }
  }, []);

  function toggleDrafts() {
    if (!window.confirm(autoDrafts
      ? "Disable auto save and delete local recovery copies? Open tabs will stay open."
      : "Save unsaved SQL and target names locally in plain text? SQL may contain sensitive data.")) return;
    try {
      if (autoDrafts) localStorage.removeItem(draftKey);
      else localStorage.setItem(draftKey, JSON.stringify(collectDrafts(tabs, connections)));
      setAutoDrafts(!autoDrafts);
    } catch {
      showFailure("Could not update local draft storage.");
    }
  }

  function flushDrafts() {
    try {
      localStorage.setItem(draftKey, JSON.stringify(collectDrafts(tabsRef.current, connectionsRef.current)));
      return true;
    } catch {
      showFailure("Drafts could not be saved. Save your scripts to files.");
      return false;
    }
  }

  useEffect(() => {
    if (!autoDrafts) return;
    const timer = window.setTimeout(flushDrafts, 600);
    window.addEventListener("pagehide", flushDrafts);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", flushDrafts);
    };
  }, [autoDrafts, tabs, connections]);

  const [closePrompt, setClosePrompt] = useState<{
    scripts: QueryTab[]; decide: (choice: "save" | "discard" | "cancel") => void;
  } | null>(null);
  const closePending = useRef(false);
  async function canClose(include: (id: string) => boolean, exiting = false) {
    if (exiting && exportControl.current) { showNotice("Finish or cancel the export first."); return false; }
    if (closePending.current) return false;
    const closing = tabs.filter(tab => include(tab.id));
    if (closing.some(tab => tab.transaction || tab.changingTransaction)) {
      showNotice("Commit or roll back the open transaction before closing.");
      return false;
    }
    if (closing.some(tab => tab.running)) {
      showNotice("Cancel the running query before closing.");
      return false;
    }
    const preserved = exiting && autoDrafts && flushDrafts();
    const scripts = closing.filter(tab => !preserved && tab.sql !== tab.savedSql);
    const dirty = [
      ...tableDesigns.filter(doc => include(doc.id) && doc.dirty).map(doc => doc.name || "New Table"),
      ...(include("design") && designDbml !== SAMPLE_DBML ? ["Database Diagram"] : []),
    ];
    if (dirty.length && !window.confirm("Discard unsaved changes?\n\n" + dirty.join("\n"))) return false;
    if (!scripts.length) return true;
    closePending.current = true;
    try {
      const choice = await new Promise<"save" | "discard" | "cancel">(decide => setClosePrompt({ scripts, decide }));
      setClosePrompt(null);
      if (choice === "cancel") return false;
      if (choice === "save") {
        for (const script of scripts) if (!(await saveScript(script))) return false;
      }
      return tabsRef.current.every(t => !include(t.id) || (!t.running && !t.transaction && !t.changingTransaction &&
        closing.some(old => old.id === t.id && old.sql === t.sql)));
    } finally { closePending.current = false; }
  }

  const closeGuard = useRef(canClose);
  closeGuard.current = canClose;
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const listener = getCurrentWindow().onCloseRequested(async event => {
      event.preventDefault();
      if (await closeGuard.current(() => true, true)) await getCurrentWindow().destroy();
    });
    return () => { void listener.then(unlisten => unlisten()); };
  }, []);

  async function closeTab(id: string) {
    if (!(await canClose(key => key === id))) return;
    const sibling = split?.first === id ? split.second : split?.second === id ? split.first : null;
    if (sibling) setSplit(null);
    const order = [
      ...tableDesigns.map((doc) => doc.id),
      ...(designRef.current ? ["design"] : []),
      ...(detailsRef.current ? ["details"] : []),
      ...tabsRef.current.map((tab) => tab.id),
    ];
    const active = tableDesignRef.current ?? (designActiveRef.current ? "design" : detailsActiveRef.current ? "details" : activeRef.current);
    if (active === id) {
      const index = order.indexOf(id);
      const next = sibling ?? order[index + 1] ?? order[index - 1] ?? null;
      setTableDesignId(next?.startsWith("td:") ? next : null);
      setDesignActive(next === "design");
      setDetailsActive(next === "details");
      if (next && next !== "design" && next !== "details" && !next.startsWith("td:")) selectQuery(next);
      else if (id === activeRef.current) setActiveTabId(null);
    }
    if (id.startsWith("td:")) {
      setTableDesigns((current) => current.filter((doc) => doc.id !== id));
      return;
    }
    if (id === "design") {
      setDesignOpen(false);
      setDesignActive(false);
      return;
    }
    if (id === "details") {
      setDetails(null);
      setDetailsActive(false);
      return;
    }
    editors.current.delete(id);
    setTabs((current) => current.filter((tab) => tab.id !== id));
  }

  async function closeTabs(keepId: string | null) {
    const remaining = retainedTabs(tabs, keepId);
    const keep = new Set(remaining.map(t => t.id));
    if (!(await canClose(key => key !== keepId && !keep.has(key)))) return;
    setSplit(null);
    if (keepId?.startsWith("td:")) {
      setTableDesigns((current) => current.filter((doc) => doc.id === keepId));
      setTableDesignId(keepId);
    } else {
      setTableDesigns([]);
      setTableDesignId(null);
    }
    if (keepId === "design") setDesignActive(true);
    else {
      setDesignOpen(false);
      setDesignActive(false);
    }
    if (keepId !== "details") {
      setDetails(null);
      setDetailsActive(false);
    } else {
      setDetailsActive(true);
    }
    for (const tab of tabs) {
      if (!keep.has(tab.id)) editors.current.delete(tab.id);
    }
    setTabs(current => current.filter(t => keep.has(t.id)));
    setActiveTabId(remaining.find(t => t.id === keepId)?.id ?? remaining.find(t => t.id === activeTabId)?.id ?? remaining[0]?.id ?? null);
  }

  function patchTab(id: string, patch: Partial<QueryTab>) {
    setTabs((current) => current.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)));
  }

  function nextRunToken(tabId: string) {
    const token = (runTokens.current.get(tabId) ?? 0) + 1;
    runTokens.current.set(tabId, token);
    return token;
  }

  function isCurrentRun(tabId: string, token: number) {
    return runTokens.current.get(tabId) === token;
  }

  async function cancelQuery() {
    const tab = tabsRef.current.find((item) => item.id === activeRef.current);
    if (!tab?.running || !tab.connectionId || tab.cancelling) return;
    patchTab(tab.id, { cancelling: true });
    try {
      await cancelSql(tab.transaction?.id ?? tab.connectionId, tab.operationId);
    } catch (reason) {
      if (tabsRef.current.find(t => t.id === tab.id)?.operationId === tab.operationId) {
        patchTab(tab.id, { cancelling: false });
        showFailure(errorText(reason));
      }
    }
  }

  const transactionChanges = useRef(new Set<string>());
  async function changeTransaction(tab: QueryTab, action: "begin" | "commit" | "rollback") {
    if (!tab.connectionId || tab.running || transactionChanges.current.has(tab.id)) return;
    transactionChanges.current.add(tab.id);
    patchTab(tab.id, { changingTransaction: true });
    try {
      if (action === "begin" && !tab.transaction) {
        const id = await invoke<string>("begin_manual", { connectionId: tab.connectionId, database: tab.database });
        patchTab(tab.id, { transaction: { id, started: Date.now() } });
      } else if (tab.transaction && action !== "begin") {
        await invoke("finish_manual", { id: tab.transaction.id, commit: action === "commit" });
        patchTab(tab.id, { transaction: undefined });
        showNotice(action === "commit" ? "Transaction committed." : "Transaction rolled back.");
        setHistoryVersion(n => n + 1);
      }
    } catch (reason) {
      const message = errorText(reason);
      if (/Session discarded|Transaction no longer exists|Transaction committed but/.test(message)) patchTab(tab.id, { transaction: undefined });
      showFailure(message, tab.id);
    } finally {
      transactionChanges.current.delete(tab.id);
      patchTab(tab.id, { changingTransaction: false });
    }
  }

  async function runQuery(updateRoutines = false, mode: "default" | "current" | "all" = "default") {
    if (detailsActiveRef.current || designActiveRef.current || tableDesignRef.current) return;
    const tab = tabsRef.current.find((item) => item.id === activeRef.current);
    if (!tab || tab.running || tab.changingTransaction || transactionChanges.current.has(tab.id)) return;
    if (!tab.connectionId) {
      openConnect();
      return;
    }
    const connection = connectionsRef.current.find(c => c.id === tab.connectionId);
    if (!targetAvailable(tab, connection)) {
      showNotice("Reconnect or select an available database before running.");
      return;
    }
    const editor = editors.current.get(tab.id);
    const model = editor?.getModel();
    const position = editor?.getPosition();
    const document = model?.getValue() ?? tab.sql;
    const target = mode === "all" ? { sql: document, selected: false } : executionSql(editor, document);
    const range = executionRange(target.sql, connection!.engine,
      model && position ? model.getOffsetAt(position) : 0, mode === "current" && !target.selected);
    if (!range) { showNotice("No executable SQL at the cursor."); return; }
    if (range.preview && !window.confirm("Ambiguous statement boundary. Execute this entire batch?\n\n" + range.sql)) return;
    if (mode === "current" && !target.selected) target.sql = range.sql;
    const startLine = range.first + (target.selected ? (editor?.getSelection()?.startLineNumber ?? 1) - 1 : 0);
    const scope = (target.selected ? "Selection" : mode === "current" ? "Current" : "Document") +
      " · lines " + startLine + "–" + (startLine + range.last - range.first) + " · " + range.count +
      (range.batch ? " SQL unit" : " statement") + (range.count === 1 ? "" : "s");
    const token = nextRunToken(tab.id);
    const started = Date.now();
    patchTab(tab.id, {
      running: true,
      cancelling: false,
      operationId: tab.id + ":" + token,
      resultTarget: connection?.username + "@" + connection?.host + ":" + connection?.port + " / " + tab.database,
      fullResults: undefined,
      resultEngine: connection?.engine,
      runStartedAt: started,
      messages: [],
      resultSets: [],
      elapsedMs: 0,
      activePane: "results",
    });
    try {
      const response = await executeSql(tab.connectionId, tab.database, target.sql, 20000, updateRoutines, tab.transaction?.id, tab.id + ":" + token);
      if (!isCurrentRun(tab.id, token)) return;
      response.messages = [{ level: "info", text: scope }, ...response.messages];
      const failed = response.messages.some((message) => message.level === "error");
      const transportError = response.messages.find(m => m.level === "error" && connectionFailure.test(m.text));
      if (transportError) {
        setConnections(items => items.map(c => c.id === tab.connectionId ? { ...c, offline: true, connectionError: transportError.text } : c));
      }
      const hasGrid = response.resultSets.some((set) => set.columns.length > 0);
      const guard = hasGrid ? undefined : response.messages.find((message) => message.level === "warn");
      patchTab(tab.id, {
        running: false,
        runStartedAt: null,
        fullResults: response.resultSets.some(s => s.rows.length > 5000 && !s.truncated)
          ? response.resultSets : undefined,
        resultSets: response.resultSets.map(s => s.rows.length > 5000 ? { ...s, rows: s.rows.slice(0, 5000), truncated: true } : s),
        messages: response.messages,
        elapsedMs: response.elapsedMs,
        activePane: failed || guard ? "messages" : "results",
      });
      if (guard) showNotice(guard.text.split("\n")[0]);
      const backedUp = response.messages.find((message) => message.text.startsWith("Backed up rows"));
      if (backedUp) showNotice(backedUp.text);
    } catch (reason) {
      if (!isCurrentRun(tab.id, token)) return;
      const text = errorText(reason);
      if (!tab.transaction && connectionFailure.test(text)) {
        setConnections(items => items.map(c => c.id === tab.connectionId ? { ...c, offline: true, connectionError: text } : c));
      }
      patchTab(tab.id, {
        running: false,
        runStartedAt: null,
        resultSets: [],
        elapsedMs: Math.round(Date.now() - started),
        activePane: "messages",
        messages: [{ level: "error", text }],
      });
    }
  }

  async function parseQuery() {
    if (detailsActiveRef.current || designActiveRef.current || tableDesignRef.current) return;
    const tab = tabsRef.current.find((item) => item.id === activeRef.current);
    if (!tab || tab.running) return;
    if (!tab.connectionId) {
      openConnect();
      return;
    }
    if (!targetAvailable(tab, connectionsRef.current.find(c => c.id === tab.connectionId))) {
      showNotice("Reconnect or select an available database before parsing.");
      return;
    }
    const target = executionSql(editors.current.get(tab.id), tab.sql);
    const token = nextRunToken(tab.id);
    const started = Date.now();
    if (tab.transaction || tab.changingTransaction) { showNotice("Finish the transaction before parsing on the main session."); return; }
    patchTab(tab.id, { running: true, cancelling: false, operationId: tab.id + ":" + token, runStartedAt: started, elapsedMs: 0 });
    try {
      const response = await parseSql(tab.connectionId, tab.database, target.sql, tab.id + ":" + token);
      if (!isCurrentRun(tab.id, token)) return;
      if (target.selected) {
        response.messages = [{ level: "info", text: "Parsed the selected text." }, ...response.messages];
      }
      patchTab(tab.id, {
        running: false,
        runStartedAt: null,
        messages: response.messages,
        elapsedMs: response.elapsedMs,
        activePane: "messages",
      });
    } catch (reason) {
      if (!isCurrentRun(tab.id, token)) return;
      const text = errorText(reason);
      if (connectionFailure.test(text)) {
        setConnections(items => items.map(c => c.id === tab.connectionId ? { ...c, offline: true, connectionError: text } : c));
      }
      patchTab(tab.id, {
        running: false,
        runStartedAt: null,
        elapsedMs: Math.round(Date.now() - started),
        activePane: "messages",
        messages: [{ level: "error", text }],
      });
    }
  }

  function formatQuery() {
    if (detailsActiveRef.current || designActiveRef.current || tableDesignRef.current) return;
    const tab = tabsRef.current.find((item) => item.id === activeRef.current);
    if (!tab) return;
    const engine = connectionsRef.current.find((item) => item.id === tab.connectionId)?.engine ?? "postgres";
    try {
      const next = formatSql(tab.sql, engine);
      const editor = editors.current.get(tab.id);
      const model = editor?.getModel();
      if (editor && model) {
        editor.executeEdits("format", [{ range: model.getFullModelRange(), text: next }]);
      } else {
        patchTab(tab.id, { sql: next });
      }
    } catch (reason) {
      patchTab(tab.id, {
        activePane: "messages",
        messages: [{ level: "error", text: errorText(reason) }],
      });
    }
  }

  function insertQuerySnippet(snippet: string) {
    const tab = tabsRef.current.find((item) => item.id === activeRef.current);
    const editor = tab ? editors.current.get(tab.id) : undefined;
    if (!editor) return;
    insertSnippet(editor, snippet);
  }

  const failure = failures[activeTabId ?? "welcome"];
  function showFailure(text: string, tab = activeTabId) {
    const safe = text.replace(/(password|pwd|token|secret|authorization|api[_-]?key)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^;,&\n]+)/gi, "$1=[redacted]")
      .replace(/(\w+:\/\/)[^@\s]+@/g, "$1[redacted]@").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
    setFailures(current => ({ ...current, [tab ?? "welcome"]: safe }));
  }

  function showNotice(text: string) {
    setNotice(text);
    window.setTimeout(() => setNotice((current) => (current === text ? "" : current)), 8000);
  }

  async function applyRename(target: RenameTarget, newName: string) {
    if (target.kind === "database" && tabsRef.current.some(t => t.connectionId === target.connectionId &&
        t.database === target.database && (t.transaction || t.changingTransaction || t.running))) {
      throw new Error("Finish running queries and transactions before renaming this database.");
    }
    if (target.kind === "table" && target.objectKind === "table" && tableDesigns.some(doc =>
      doc.connectionId === target.connectionId && doc.database === target.database &&
      doc.schema === target.schema && doc.name === target.name
    )) {
      throw new Error("Close the table designer for this table before renaming it.");
    }
    const message = await renameObject(
      target.connectionId,
      target.kind,
      target.database,
      target.kind !== "database" ? target.schema : "",
      target.kind !== "database" ? target.name : target.database,
      newName,
    );
    const source = connectionsRef.current.find(c => c.id === target.connectionId);
    if (source) {
      const pins = readPins().map(pin => {
        if (pin.profile !== profileKey(source) || pin.database !== target.database) return pin;
        if (target.kind === "database") return { ...pin, database: newName, schema: source.engine === "mysql" ? newName : pin.schema };
        return pin.schema === target.schema && pin.name === target.name && pin.kind === target.objectKind
          ? { ...pin, name: newName } : pin;
      });
      try { localStorage.setItem(pinKey, JSON.stringify(pins)); } catch { showFailure("Could not update pins."); }
    }
    if (target.kind === "database") {
      setConnections((current) =>
        current.map((connection) => {
          if (connection.id !== target.connectionId) return connection;
          return {
            ...connection,
            database: connection.database === target.database ? newName : connection.database,
            databases: connection.databases.map((database) => (database === target.database ? newName : database)),
          };
        }),
      );
      setTabs((current) =>
        current.map((tab) =>
          tab.connectionId === target.connectionId && tab.database === target.database
            ? { ...tab, database: newName }
            : tab,
        ),
      );
      setContext((current) =>
        current && current.connectionId === target.connectionId && current.database === target.database
          ? { ...current, database: newName }
          : current,
      );
    } else {
      setDetails(current => current && current.connection.id === target.connectionId &&
        current.database === target.database && current.folder === target.objectKind
        ? { ...current, objects: current.objects.map(item =>
            item.schema === target.schema && item.name === target.name ? { ...item, name: newName } : item) }
        : current);
    }
    setExplorerReload((value) => value + 1);
    setRename(null);
    showNotice(message);
  }

  function routineTitle(connectionId: string, object: DbObject): string {
    const engine = connectionsRef.current.find((item) => item.id === connectionId)?.engine ?? "postgres";
    return objectTabTitle(engine, object.schema, object.name);
  }

  async function openRoutine(connectionId: string, database: string, object: DbObject) {
    const title = routineTitle(connectionId, object);
    try {
      const sql = await scriptRoutine(connectionId, database, object.schema, object.name, object.kind);
      openTab(connectionId, database, sql.endsWith("\n") ? sql : `${sql}\n`, title);
    } catch (reason) {
      openTab(connectionId, database, `-- ${errorText(reason)}\n`, title);
    }
  }



  function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const size = 0x8000;
    for (let index = 0; index < bytes.length; index += size) {
      binary += String.fromCharCode(...bytes.subarray(index, index + size));
    }
    return btoa(binary);
  }

  const savingScript = useRef(false);
  async function saveScript(tab: QueryTab, asCopy = false) {
    if (savingScript.current) return;
    savingScript.current = true;
    try {
      const file = tab.title.replace(/[\\/:*?"<>|]/g, "_");
      const defaultPath = /\.sql$/i.test(file) ? file : file + ".sql";
      let path = asCopy ? undefined : tab.filePath;
      if (path) {
        const disk = await invoke<string>("read_text_file", { path, maxBytes: SCRIPT_FILE_LIMIT }).catch(() => null);
        if (disk === null || disk !== tab.savedSql) {
          if (!window.confirm("The file changed on disk or cannot be read. Save to a different file?")) return;
          path = undefined;
        }
      }
      if (!path && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)) {
        path = await invoke<string | null>("plugin:dialog|save", {
          options: { defaultPath, filters: [{ name: "SQL script", extensions: ["sql"] }] },
        }) ?? undefined;
        if (!path) return;
        if (tab.filePath && path.toLowerCase() === tab.filePath.toLowerCase()) {
          showNotice("Choose a different file for this copy.");
          return;
        }
      }
      if (path) await invoke("write_text_file", { path, contents: tab.sql });
      else if (await saveSqlFile(defaultPath, tab.sql) !== "saved") return;
      patchTab(tab.id, { savedSql: tab.sql, filePath: path, title: path?.split(/[/\\]/).pop() || defaultPath });
      showFailure("", tab.id);
      showNotice("SQL script saved.");
      return true;
    } catch (reason) {
      showFailure(errorText(reason));
    } finally {
      savingScript.current = false;
    }
  }

  async function saveSqlFile(fileName: string, contents: string): Promise<"saved" | "cancelled"> {
    return saveFile(fileName, contents, { name: "SQL script", extensions: ["sql"] });
  }

  async function saveFile(
    fileName: string,
    contents: string | Uint8Array,
    filter: { name: string; extensions: string[] },
  ): Promise<"saved" | "cancelled"> {
    const tauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
    if (!tauri) {
      const blob = new Blob(
        typeof contents === "string" ? [contents] : [Uint8Array.from(contents).buffer],
        { type: typeof contents === "string" ? "text/plain;charset=utf-8" : "application/octet-stream" },
      );
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      link.click();
      URL.revokeObjectURL(url);
      return "saved";
    }
    const path = await invoke<string | null>("plugin:dialog|save", {
      options: {
        defaultPath: fileName,
        filters: [filter],
      },
    });
    if (!path) return "cancelled";
    if (typeof contents === "string") {
      await invoke("write_text_file", { path, contents });
    } else {
      await invoke("write_binary_file", { path, contentsBase64: bytesToBase64(contents) });
    }
    return "saved";
  }

  function openScriptContents(name: string, contents: string, path?: string) {
    const chosen = chooseConnection();
    openTab(chosen.connectionId, chosen.database, contents, name, path);
    showNotice(`Opened ${name}.`);
  }

  async function openScriptFromPath(path: string) {
    try {
      const contents = await invoke<string>("read_text_file", {
        path,
        maxBytes: SCRIPT_FILE_LIMIT,
      });
      const name = path.split(/[/\\]/).pop() || "script.sql";
      openScriptContents(name, contents, path);
    } catch (reason) {
      showFailure(errorText(reason));
    }
  }
  openScriptContentsRef.current = openScriptContents;
  openScriptFromPathRef.current = openScriptFromPath;

  async function openScriptFile(): Promise<void> {
    const tauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
    if (!tauri) {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".sql,.txt,.pgsql,.mysql,.mssql,text/plain,text/sql";
      input.onchange = () => {
        const file = input.files?.[0];
        if (!file) return;
        void file
          .text()
          .then((contents) => openScriptContents(file.name, contents))
          .catch((reason) => showFailure(errorText(reason)));
      };
      input.click();
      return;
    }
    const picked = await invoke<string | null>("plugin:dialog|open", {
      options: {
        title: "Open SQL Script or Backup",
        multiple: false,
        directory: false,
        filters: [
          { name: "SQL script / backup", extensions: ["sql", "txt", "pgsql", "mysql", "mssql"] },
          { name: "All files", extensions: ["*"] },
        ],
      },
    });
    if (!picked) return;
    await openScriptFromPath(picked);
  }

  async function openTextFile(): Promise<{ name: string; contents: string } | null> {
    const tauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
    if (!tauri) {
      return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".dbdesign,.dbml,.json,text/plain";
        let settled = false;
        const finish = (value: { name: string; contents: string } | null) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        input.onchange = () => {
          const file = input.files?.[0];
          if (!file) {
            finish(null);
            return;
          }
          void file.text().then((contents) => finish({ name: file.name, contents })).catch(() => finish(null));
        };
        input.addEventListener("cancel", () => finish(null));
        input.click();
      });
    }
    const picked = await invoke<string | null>("plugin:dialog|open", {
      options: {
        title: "Open Database Design",
        multiple: false,
        directory: false,
        filters: [{ name: "Database design", extensions: ["dbdesign", "dbml"] }],
      },
    });
    if (!picked) return null;
    const contents = await invoke<string>("read_text_file", { path: picked });
    const name = picked.split(/[/\\]/).pop() || "DatabaseDesign.dbdesign";
    return { name, contents };
  }

  async function exportSets(format: "xlsx" | "json", sets: ResultSet[], title: string) {
    if (exportControl.current) return;
    const grids = maskResults(sets, maskNames).filter(set => set.columns.length);
    if (!grids.length) return showNotice("There is no result set to save.");
    const count = grids.reduce((sum,g) => sum + g.rows.length, 0);
    if (grids.some(g => g.truncated) && !window.confirm("Partial results. Export only the " + count + " loaded rows across " + grids.length + " result sets?")) return;
    const name = (title.replace(/\.sql$/i, "").replace(/[\\/:*?"<>|]/g, "_") || "results") + "." + format;
    const filter = { name: format === "json" ? "JSON" : "Excel workbook", extensions: [format] };
    const controller = new AbortController();
    const signal = controller.signal;
    exportControl.current = controller;
    const id = crypto.randomUUID();
    let staged = false;
    let worker: Worker | undefined;
    try {
      const desktop = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
      const path = desktop ? await invoke<string | null>("plugin:dialog|save", {
        options: {defaultPath:name, filters:[filter]},
      }) : name;
      if (!path) return;
      setExportProgress({label:"Preparing " + count.toLocaleString() + " rows · " + grids.length + " result sets", percent:0});
      const bytes = await new Promise<Uint8Array>((resolve, reject) => {
        worker = new Worker(new URL("./results.worker.ts", import.meta.url), {type:"module"});
        signal.addEventListener("abort", () => reject(new Error("Cancelled")), {once:true});
        worker.onerror = event => reject(new Error(event.message || "Export worker failed."));
        worker.onmessage = ({data}) => data.error ? reject(new Error(data.error)) : resolve(data.bytes);
        worker.postMessage({format, grids});
      });
      worker?.terminate();
      if (signal.aborted) return;
      if (desktop) {
        const chunk = 512 * 1024;
        for (let offset = 0; offset < bytes.length; offset += chunk) {
          if (signal.aborted) return;
          const part = bytes.subarray(offset, offset + chunk);
          await exportInvoke("export_chunk", {id, path: offset === 0 ? path : undefined, data: bytesToBase64(part)});
          staged = true;
          setExportProgress({label: "Writing " + name, percent: Math.floor(98 * (offset + part.length) / bytes.length)});
        }
        if (signal.aborted) return;
        setExportProgress({label:"Finalizing " + name,percent:99,committing:true});
        await exportInvoke("export_chunk", {id, finish:true});
        staged = false;
      } else {
        await saveFile(name, bytes, filter);
      }
      showFailure("");
      showNotice(count.toLocaleString() + (desktop ? " rows saved to " : " rows prepared for download: ") + path);
      void logEvent("info", "export", "Exported " + count + " rows as " + format.toUpperCase()).catch(() => undefined);
    } catch (reason) {
      if (!signal.aborted) showFailure("Export failed: " + errorText(reason));
    } finally {
      worker?.terminate();
      if (staged) await exportInvoke("export_chunk", {id}).catch(() => undefined);
      if (signal.aborted) showNotice("Export cancelled.");
      exportControl.current = null;
      setExportProgress(null);
    }
  }

  function exportResults(format: "xlsx" | "json", index?: number) {
    if (!activeTab) return;
    const scope = (sets: ResultSet[]) => sets.filter(s => s.columns.length).filter((_,i) => index == null || i === index);
    const limited = scope(activeTab.resultSets);
    const title = index == null ? activeTab.title : activeTab.title.replace(/\.sql$/i, "") + "-result-" + (index + 1);
    if (activeTab.fullResults && limited.some(g => g.truncated) && scope(activeTab.fullResults).every(g => !g.truncated)) {
      const full = scope(activeTab.fullResults);
      const total = full.reduce((n, s) => n + s.rows.length, 0);
      if (window.confirm("Export all " + total + " captured rows? Choose Cancel to review the limited export instead.")) {
        void exportSets(format, full, title);
        return;
      }
    }
    void exportSets(format, limited, title);
  }

  async function clearSavedHistory() {
    try {
      if (!(await confirmHistoryDeletion())) return;
      setHistoryVersion((value) => value + 1);
      showNotice("History cleared.");
    } catch (reason) {
      showFailure(errorText(reason));
    }
  }

  async function rollbackSaved(detail: HistoryDetail) {
    const matches = connections.filter(
      (item) => item.username === detail.account && item.engine === detail.engine && `${item.host}:${item.port}` === detail.server,
    );
    const connection = matches.find((item) => item.id === activeTab?.connectionId) ?? (matches.length === 1 ? matches[0] : undefined);
    if (!connection && matches.length > 1) throw new Error("Select the target connection in a query tab first.");
    if (!connection) {
      throw new Error(`Connect to ${detail.server} before rolling back this change.`);
    }
    if (connection.readOnly || connection.offline) throw new Error("Select an online, writable connection.");
    const preview = await rollbackHistory(connection.id, detail.id);
    const approved = await new Promise<boolean>(decide => setRestorePreview({
      target: connection.username + " @ " + detail.server + " / " + detail.databaseName,
      detail, current: preview.resultSets, decide,
    }));
    setRestorePreview(null);
    if (!approved) return;
    const response = await rollbackHistory(connection.id, detail.id, preview.resultSets);
    setHistoryVersion((value) => value + 1);
    const failed = response.messages.find((message) => message.level === "error");
    if (failed) throw new Error(failed.text);
    showNotice(response.messages[0]?.text ?? "Restored the backed-up rows.");
  }

  function openScriptDialog(
    connectionId: string,
    database: string,
    object: DbObject | null,
    preset: ScriptPreset,
  ) {
    setScriptJob({ connectionId, database, object, preset });
    setMenu(null);
  }

  const runRef = useRef(runQuery);
  const parseRef = useRef(parseQuery);
  const cancelRef = useRef(cancelQuery);
  const formatRef = useRef(formatQuery);
  const newQueryRef = useRef(() => newQuery());
  runRef.current = runQuery;
  parseRef.current = parseQuery;
  cancelRef.current = cancelQuery;
  formatRef.current = formatQuery;
  newQueryRef.current = () => newQuery();

  function openConnect(selection?: string | null) {
    if (pendingConnect.current) return;
    setConnectSelection(selection);
    setConnectError("");
    setConnectOpen(true);
  }

  async function quickConnect(profile: Profile) {
    if (!profile.rememberPassword && !profile.windowsAuth) {
      openConnect(profile.id);
      return;
    }
    if (pendingConnect.current) return;
    setConnectingId(profile.id);
    try {
      const { id, rememberPassword, lastConnectedAt, ...payload } = profile;
      await handleConnect({ ...payload, password: "", savedProfileId: rememberPassword ? id : undefined }, profile);
    } catch (reason) {
      setConnectSelection(profile.id);
      setConnectError(errorText(reason));
      setConnectOpen(true);
    } finally {
      setConnectingId(null);
    }
  }

  function cancelConnect() {
    pendingConnect.current?.abort();
    pendingConnect.current = null;
    setConnectOpen(false);
  }

  async function handleConnect(payload: ConnectPayload, profile: Profile) {
    if (pendingConnect.current) throw new Error("A connection is already in progress.");
    const attempt = new AbortController();
    pendingConnect.current = attempt;
    try {
      const connection = { ...await connectServer(payload), environment: profile.environment || "Unspecified" as const, readOnly: payload.readOnly };
      if (attempt.signal.aborted) {
        await disconnectServer(connection.id);
        return;
      }
      setConnections(current => [...current, connection]);
      setContext({ connectionId: connection.id, database: connection.database });
      setConnectOpen(false);
      setConnectError("");
      openTab(connection.id, connection.database);
      try {
        const saved = await saveProfile(connection.id, { ...profile, lastConnectedAt: new Date().toISOString() });
        setConnections(items => items.map(c => c.id === connection.id ? { ...c, profileId: saved.id } : c));
      } catch (reason) {
        showNotice("Connected for this session. Profile not saved: " + errorText(reason));
        return;
      }
      await loadProfiles().then(setRecent).catch(() => showFailure("Could not refresh recent connections."));
    } finally {
      if (pendingConnect.current === attempt) pendingConnect.current = null;
    }
  }

  async function refreshConnection(id: string) {
    if (tabsRef.current.some(t => t.connectionId === id && t.running)) {
      showNotice("Wait for active queries before reconnecting.");
      return;
    }
    try {
      const databases = await listDatabases(id, true);
      setConnections((current) =>
        current.map((connection) => (connection.id === id ? { ...connection, databases, offline: false, connectionError: undefined } : connection)),
      );
      const missing = new Set(tabsRef.current.filter(tab => tab.connectionId === id && tab.database && !databases.includes(tab.database))
        .map(tab => tab.database));
      showNotice(missing.size ? "Connected. Unavailable: " + [...missing].join(", ") + ". Select another database before running."
        : "Connected. Review the selected database before running.");
    } catch (reason) {
      setConnections(items => items.map(c => c.id === id ? { ...c, offline: true, connectionError: errorText(reason) } : c));
      showFailure(errorText(reason));
    }
  }

  async function disconnect(id: string) {
    if (tabsRef.current.some(t => t.connectionId === id && (t.transaction || t.changingTransaction))) {
      showNotice("Commit or roll back open transactions before disconnecting.");
      return;
    }
    if (tabsRef.current.some(t => t.connectionId === id && t.running)) {
      showNotice("Cancel running queries before disconnecting.");
      return;
    }
    try { await disconnectServer(id); } catch (reason) { showFailure(errorText(reason)); return; }
    setTabs(items => items.map(t => t.connectionId === id ? { ...t, connectionId: null } : t));
    setDetails(current => current?.connection.id === id ? null : current);
    if (detailsConnection?.id === id) setDetailsActive(false);
    setConnections((current) => current.filter((connection) => connection.id !== id));
    if (context?.connectionId === id) setContext(null);
  }

  function startDrag(kind: "explorer" | "results" | "ai", event: ReactMouseEvent) {
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = explorerWidth;
    const startHeight = resultsHeight;
    const startAi = aiWidth;
    const move = (ev: MouseEvent) => {
      if (kind === "explorer") {
        setExplorerWidth(Math.min(560, Math.max(200, startWidth + ev.clientX - startX)));
      } else if (kind === "ai") {
        setAiWidth(Math.min(640, Math.max(280, startAi - (ev.clientX - startX))));
      } else {
        setResultsHeight(Math.min(window.innerHeight - 220, Math.max(110, startHeight - (ev.clientY - startY))));
      }
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  useEffect(() => {
    const connectionId = activeTab?.connectionId;
    const database = activeTab?.database ?? "";
    const connection = connections.find((item) => item.id === connectionId);
    const engine = connection?.engine;
    if (!connectionId || !database || !engine) {
      setCatalogStatus("");
      setSqlCatalog(emptyCatalog(engine ?? "postgres"));
      return;
    }
    const known = connection?.databases ?? [];
    const databases =
      database && !known.some((item) => item.toLowerCase() === database.toLowerCase()) ? [database, ...known] : known;
    let cancel = false;
    const key = JSON.stringify([connectionId, database]);
    const loadCatalog = async (target: string): Promise<SqlCatalog> => {
      const [objects, columns, metadata] = await Promise.all([
        listObjects(connectionId, target), listAllColumns(connectionId, target),
        invoke<ResultSet[]>("editor_metadata", { connectionId, database: target }).catch(() => null),
      ]);
      return {
        engine, connectionId, database: target, databases, foreignKeys: metadata?.[0]?.rows, parameters: metadata?.[1]?.rows,
        tables: objects.filter((object) => object.kind === "table" || object.kind === "view"),
        routines: objects.filter((object) => object.kind === "procedure" || object.kind === "function"),
        columns,
      };
    };
    // Clear the previous tab's metadata before any asynchronous request.
    const initial = catalogCache.current.get(key) ?? { ...emptyCatalog(engine), database, databases };
    setCatalogStatus("Refreshing catalog…");
    setSqlCatalog(initial, loadCatalog);
    loadCatalog(database)
      .then((loaded) => {
        if (cancel) return;
        catalogCache.current.set(key, loaded);
        if (catalogCache.current.size > 12) catalogCache.current.delete(catalogCache.current.keys().next().value!);
        setSqlCatalog(loaded, loadCatalog);
        setCatalogStatus(!loaded.parameters || !loaded.foreignKeys || loaded.columns.length >= 4000
          ? "Partial catalog · Ctrl+Shift+R" : "Catalog ready");
      })
      .catch(() => {
        if (cancel) return;
        setSqlCatalog(initial, loadCatalog);
        setCatalogStatus("Stale catalog · Ctrl+Shift+R");
      });
    return () => {
      cancel = true;
    };
  }, [activeTab?.connectionId, activeTab?.database, connections, explorerReload, catalogRevision]);

  useEffect(() => {
    for (const tab of tabs) {
      const model = editors.current.get(tab.id)?.getModel();
      const engine = connections.find((item) => item.id === tab.connectionId)?.engine;
      if (model && engine) bindModelEngine(model, engine);
    }
  }, [tabs, connections]);

  async function showPlan(actual: boolean) {
    if (masking) return showNotice("Execution plans are hidden by Data Masking.");
    const tab = tabsRef.current.find(t => t.id === activeRef.current);
    const connection = connectionsRef.current.find(c => c.id === tab?.connectionId);
    if (!tab || !connection || !targetAvailable(tab, connection)) return showNotice("Choose an online database first.");
    if (tab.transaction || tab.running || tab.changingTransaction) return showNotice("Finish the current operation or transaction first.");
    const sql = executionSql(editors.current.get(tab.id), tab.sql).sql;
    const destination = connection.username + "@" + connection.host + ":" + connection.port + " / " + tab.database;
    const title = (actual ? "Actual" : "Estimated") + " plan · " + destination;
    if (actual && !window.confirm("Actual Plan executes this SELECT on " + destination + ". Continue?\n\n" + sql)) return;
    patchTab(tab.id, { changingTransaction: true });
    setCatalogStatus("Loading execution plan…");
    try {
      const raw = await invoke<string>("query_plan", { connectionId: connection.id, database: tab.database, sql, actual });
      setPlan({ title, raw });
      void logEvent("info", "plan", title).catch(() => undefined);
    } catch (reason) {
      showNotice(title + ": " + errorText(reason));
    } finally {
      patchTab(tab.id, { changingTransaction: false });
      setCatalogStatus(s => s === "Loading execution plan…" ? "" : s);
    }
  }

  function goToDefinition(id: string) {
    const tab = tabsRef.current.find(t => t.id === id);
    const editor = editors.current.get(id);
    const model = editor?.getModel(), position = editor?.getPosition();
    if (!tab?.connectionId || !model || !position) return;
    const connectionId = tab.connectionId, database = tab.database;
    const catalog = catalogCache.current.get(JSON.stringify([connectionId, database]));
    if (!catalog) return showNotice("Catalog unavailable. Refresh with Ctrl+Shift+R.");
    const word = model.getWordAtPosition(position);
    if (!word) return;
    const prefix = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
    const schema = prefix.match(/([\w$]+)[\]"\x60]?\s*\.\s*[\["\x60]?$/)?.[1];
    const refs = editorReferences(model.getValue(), model.getOffsetAt(position), catalog);
    const objects = [...catalog.tables, ...catalog.routines].filter(o =>
      (o.name.toLowerCase() === word.word.toLowerCase() && (!schema || o.schema.toLowerCase() === schema.toLowerCase())) ||
      (!schema && refs.some(r => r.alias && r.alias.toLowerCase() === word.word.toLowerCase() && r.name === o.name && r.schema === o.schema)));
    const choices = objects.flatMap(object => {
      const routine = object.kind === "procedure" || object.kind === "function";
      const signatures = routine ? routineSignatures(catalog, object.name, object.schema) : [];
      return (signatures.length ? signatures : [undefined]).map(signature => ({
        label: object.kind + " " + object.schema + "." + object.name + (signature ? "(" + signature.parameters.map(p => p.label).join(", ") + ")" : ""),
        open: async () => {
          setDefinitionChoices([]);
          try {
            const sql = routine
              ? await scriptRoutine(connectionId, database, object.schema, object.name, object.kind, signature?.specific)
              : (await generateScript(connectionId, database, object.schema, object.name, object.kind, true, false)).sql;
            if (!sql.trim() || !/\b(create|alter)\b/i.test(sql)) throw new Error("No definition available. Check permissions.");
            openTab(connectionId, database, sql, object.schema + "." + object.name + ".sql");
          } catch (reason) { showFailure(errorText(reason)); }
        },
      }));
    });
    if (choices.length === 1) void choices[0].open();
    else if (choices.length) setDefinitionChoices(choices);
    else showNotice("Definition not found. Check name, permissions and catalog freshness.");
  }

  const beforeMount: BeforeMount = (monaco) => {
    registerSqlEditor(monaco);
    defineSqlThemes(monaco);
  };

  function toggleTheme() {
    setTheme((current) => {
      const next = current === "dark" ? "light" : "dark";
      applyTheme(next);
      return next;
    });
  }

  const menuQuery = tabs.find(tab => tab.id === tabMenu?.id);
  const rowCount = activeTab?.resultSets.reduce((sum, set) => sum + set.rows.length, 0) ?? 0;
  const editorLocked = detailsActive || designActive || tableDesignId !== null;
  useEffect(() => {
    const save = (event: KeyboardEvent) => {
      const modal = Array.from(document.querySelectorAll<HTMLElement>(".overlay")).pop();
      if (modal) {
        if (event.key === "Tab") {
          const controls = Array.from(modal.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]"))
            .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length);
          const first = controls[0], last = controls[controls.length - 1];
          if (!controls.includes(document.activeElement as HTMLElement) || document.activeElement === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }
        if (!modal.contains(event.target as Node) && event.key !== "Escape") event.stopPropagation();
        return;
      }
      if (hasPrimaryMod(event) && event.shiftKey && isLetterKey(event, "p")) {
        event.preventDefault();
        event.stopPropagation();
        openPalette();
        return;
      }
      if (!hasPrimaryMod(event) || !isLetterKey(event, "s") || editorLocked || !activeTab || document.querySelector(".overlay")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void saveScript(activeTab, event.shiftKey);
    };
    window.addEventListener("keydown", save, true);
    return () => window.removeEventListener("keydown", save, true);
  }, [activeTab, editorLocked]);
  useEffect(() => {
    if (editorLocked || !activeTabId) return;
    const frame = requestAnimationFrame(() => {
      if (activeRef.current === activeTabId) editors.current.get(activeTabId)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeTabId, editorLocked]);
  function insertExplorerName(source: ExplorerLocation, x: number, y: number) {
    for (const [id, editor] of editors.current) {
      const node = editor.getDomNode();
      if (!node?.contains(document.elementFromPoint(x, y))) continue;
      const position = editor.getTargetAtClientPoint(x, y)?.position;
      const tab = tabsRef.current.find(t => t.id === id);
      if (!position || !tab || tab.running) return;
      const target = connectionsRef.current.find(c => c.id === tab.connectionId);
      if (tab.connectionId !== source.connection.id &&
          !window.confirm("Insert a name from " + source.connection.name + " into " + (target?.name || "an offline tab") + "?")) return;
      const { lineNumber, column } = position;
      editor.pushUndoStop();
      editor.executeEdits("explorer", [{
        range: { startLineNumber: lineNumber, startColumn: column, endLineNumber: lineNumber, endColumn: column },
        text: qualified(source, target?.engine),
      }]);
      editor.pushUndoStop();
      editor.focus();
      return;
    }
  }

  const objectActions: ObjectActions = {
    onNewQuery: newQuery,
    onSelectTop: openTab,
    onDesignTable: openTableDesign,
    onScriptRoutine: openRoutine,
    onGenerateScript: async (...args) => openScriptDialog(...args),
    onDropObject: (connection, database, object) => setDropTarget({ connection, database, object }),
    onRenameObject: (connectionId, database, object) => setRename({
      kind: object.kind === "procedure" ? "procedure" : "table", objectKind: object.kind,
      connectionId, database, schema: object.schema, name: object.name,
    }),
  };



  const welcome = (
    <div className="welcome" onClick={e => { if ((e.target as HTMLElement).closest("button")) setWelcomeOpen(false); }}>
      <h1>DBCraft</h1>
      <div className="welcome-columns">
        <section>
          <h2>Start</h2>
          <button onClick={() => openConnect(null)}><PlugIcon />New connection</button>
          <button onClick={() => newQuery()}><NewQueryIcon />New query</button>
          <button onClick={() => void openScriptFile()}><OpenIcon />Open SQL file...</button>
          <h2>Recent connections</h2>
          {!recent.length && <p>Choose New connection to connect to a server.</p>}
          {[...recent].sort((a,b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)).slice(0, 5).map(profile => (
            <button key={profile.id} disabled={connectingId !== null} onClick={() => void quickConnect(profile)}>
              <ConnectIcon />{connectingId === profile.id ? "Connecting..." : profile.name}
              <small>{profile.pinnedAt ? "Pinned / " : ""}{profile.environment || engineLabel(profile.engine)}</small>
            </button>
          ))}
        </section>
        <section>
          <h2>Keyboard shortcuts</h2>
          <p>Command Palette <kbd>Ctrl+Shift+P</kbd></p>
          <p>New query <kbd>Ctrl+N</kbd></p>
          <p>Run query <kbd>F5</kbd></p>
          <p>Parse query <kbd>Ctrl+F5</kbd></p>
          <p>Format SQL <kbd>Shift+Alt+F</kbd></p>
        </section>
      </div>
    </div>
  );

  return (
    <RowHeight.Provider value={rowHeight}><div
      className="ssms"
      style={{ "--row-height": rowHeight + "px", "--ui-size": size + "px", "--button-height": (compact ? size + 11 : size + 17) + "px" } as React.CSSProperties}
      onMouseDown={() => {
        setMenu(null);
        setTabMenu(null);
      }}
    >
      <div className="menu-bar">
        <Menu
          label="File"
          open={menu === "File"}
          hot={menu !== null}
          onOpen={() => setMenu(menu === "File" ? null : "File")}
          onHover={() => setMenu("File")}
          onDismiss={() => setMenu(null)}
          items={[
            { label: "New Query", hint: "Ctrl+N", icon: <NewQueryIcon />, action: () => newQuery() },
            {
              label: "Open Script...",
              hint: "",
              icon: <OpenIcon />,
              action: () => void openScriptFile(),
            },
            { label: "Save Script As...", hint: "Ctrl+Shift+S", icon: <ScriptIcon />, disabled: editorLocked || !activeTab, action: () => activeTab && void saveScript(activeTab, true) },
            { label: autoDrafts ? "Disable Draft Auto Save" : "Enable Draft Auto Save", hint: "", icon: <ScriptIcon />, action: toggleDrafts },
            { label: "Save Script", hint: "Ctrl+S", icon: <ScriptIcon />, disabled: editorLocked || !activeTab, action: () => activeTab && void saveScript(activeTab) },
            { label: "Connect...", hint: "", icon: <PlugIcon />, action: () => openConnect() },
            ...recent.slice(0, 5).map((profile) => ({
              label: `Connect to ${profile.name}`,
              hint: engineLabel(profile.engine),
              icon: <ConnectIcon />,
              disabled: connectingId !== null,
              action: () => void quickConnect(profile),
            })),
            {
              label: "Generate Scripts...",
              hint: "",
              icon: <ScriptIcon />,
              disabled: !activeTab?.connectionId || !activeTab.database,
              action: () => {
                if (activeTab?.connectionId && activeTab.database) {
                  openScriptDialog(activeTab.connectionId, activeTab.database, null, "schema");
                }
              },
            },
            {
              label: "Backup Database...",
              hint: "",
              icon: <BackupIcon />,
              disabled: !activeTab?.connectionId || !activeTab.database,
              action: () => {
                if (activeTab?.connectionId && activeTab.database) {
                  openScriptDialog(activeTab.connectionId, activeTab.database, null, "backup");
                }
              },
            },
            ...(activeConnection?.engine === "mssql" ? [{
              label: "Full Backup (.bak)...",
              hint: "SQL Server",
              icon: <BackupIcon />,
              disabled: activeConnection?.engine !== "mssql" || !activeTab?.database,
              action: () => {
                if (activeConnection?.engine === "mssql" && activeTab?.database) {
                  setFullBackupTarget({ connectionId: activeConnection.id, database: activeTab.database });
                }
              },
            }] : []),
            {
              label: "Disconnect",
              hint: "",
              icon: <DisconnectIcon />,
              disabled: !activeConnection,
              action: () => activeConnection && void disconnect(activeConnection.id),
            },
            {
              label: "Close",
              hint: "Ctrl+W",
              icon: <CloseIcon />,
              disabled: !activeTab,
              action: () => activeTab && closeTab(activeTab.id),
            },
            { label: "sep" },
            {
              label: "Exit",
              hint: "",
              icon: <ExitIcon />,
              action: () => {
                try {
                  void getCurrentWindow().close();
                } catch {
                  window.close();
                }
              },
            },
          ]}
        />
        <Menu
          label="View"
          open={menu === "View"}
          hot={menu !== null}
          onOpen={() => setMenu(menu === "View" ? null : "View")}
          onHover={() => setMenu("View")}
          onDismiss={() => setMenu(null)}
          items={[
            {
              label: showExplorer ? "Hide Object Explorer" : "Object Explorer",
              hint: "",
              icon: <ExplorerIcon />,
              action: () => setShowExplorer((value) => !value),
            },
            { label: "Command Palette", hint: "Ctrl+Shift+P", icon: <KeyboardIcon />, action: openPalette },
            { label: "Compact mode", hint: compact ? "On" : "Off", icon: <ExplorerIcon />, action: () => setCompact(!compact) },
            { label: "Increase text size", hint: size + "px", icon: <ExplorerIcon />, disabled: size >= 18, action: () => setSize(size + 1) },
            { label: "Decrease text size", hint: size + "px", icon: <ExplorerIcon />, disabled: size <= 12, action: () => setSize(size - 1) },
            { label: "History", hint: "", icon: <HistoryIcon />, action: () => setHistoryOpen(true) },
            {
              label: "Dark mode",
              hint: theme === "dark" ? "On" : "Off",
              icon: theme === "dark" ? <SunIcon /> : <MoonIcon />,
              action: () => toggleTheme(),
            },
          ]}
        />
        <Menu
          label="Query"
          open={menu === "Query"}
          hot={menu !== null}
          onOpen={() => setMenu(menu === "Query" ? null : "Query")}
          onHover={() => setMenu("Query")}
          onDismiss={() => setMenu(null)}
          items={[
            { label: "Estimated Plan", hint: "", icon: <PlayIcon />, disabled: editorLocked || !activeTab || activeTab.running || activeTab.changingTransaction, action: () => void showPlan(false) },
            { label: "Actual Plan…", hint: "", icon: <PlayIcon />, disabled: editorLocked || !activeTab || activeTab.running || activeTab.changingTransaction, action: () => void showPlan(true) },
            { label: "Refresh Catalog", hint: "Ctrl+Shift+R", icon: <RefreshIcon />, disabled: editorLocked || !activeTab?.connectionId, action: () => refreshCatalog(n => n+1) },
            { label: "Run Current", hint: "Ctrl+Enter", icon: <PlayIcon />, disabled: editorLocked || !activeTab || activeTab.running, action: () => void runQuery(false, "current") },
            { label: "Run All", hint: "", icon: <PlayIcon />, disabled: editorLocked || !activeTab || activeTab.running, action: () => void runQuery(false, "all") },
            { label: "Execute", hint: "F5", icon: <PlayIcon />, disabled: editorLocked || !activeTab || activeTab.running, action: () => void runQuery() },
            {
              label: "Update functions, views and procedures from script",
              hint: "",
              icon: <PlayIcon />,
              disabled: editorLocked || !activeTab || activeTab.running || activeConnection?.engine !== "mssql",
              action: () => void runQuery(true),
            },
            {
              label: "Cancel Executing Query",
              hint: "Esc",
              icon: <StopIcon />,
              disabled: editorLocked || !activeTab?.running,
              action: () => void cancelQuery(),
            },
            {
              label: "Parse",
              hint: "Ctrl+F5",
              icon: <CheckIcon />,
              disabled: editorLocked || !activeTab || activeTab.running,
              action: () => void parseQuery(),
            },
            {
              label: "Format SQL",
              hint: "Shift+Alt+F",
              icon: <FormatIcon />,
              disabled: editorLocked || !activeTab,
              action: () => formatQuery(),
            },
            { label: "sep" },
            {
              label: "Save Results as Excel",
              hint: "",
              icon: <ExcelIcon />,
              disabled: !activeTab?.resultSets.some((set) => set.columns.length > 0),
              action: () => void exportResults("xlsx"),
            },
            {
              label: "Save Results as JSON",
              hint: "",
              icon: <JsonIcon />,
              disabled: !activeTab?.resultSets.some((set) => set.columns.length > 0),
              action: () => void exportResults("json"),
            },
            { label: "sep" },
            ...sqlSnippets(activeConnection?.engine ?? "postgres").filter((snippet) =>
              ["select", "ins", "upd", "join", "cte", "page", "createtable", "createproc"].includes(snippet.label),
            ).map((snippet) => ({
              label: `Insert ${snippet.detail}`,
              hint: "",
              icon: <InsertIcon />,
              disabled: editorLocked || !activeTab,
              action: () => insertQuerySnippet(snippet.insertText),
            })),
          ]}
        />
        <Menu
          label="Tools"
          open={menu === "Tools"}
          hot={menu !== null}
          onOpen={() => setMenu(menu === "Tools" ? null : "Tools")}
          onHover={() => setMenu("Tools")}
          onDismiss={() => setMenu(null)}
          items={[
            { label: "Data Compare & Synchronization", hint: "", icon: <DesignIcon />, action: () => setDataCompare(true) },
            { label: "SQL Snippets", hint: "", icon: <ScriptIcon />, action: () => setSnippetsOpen(true) },
            { label: "Data Masking", hint: masking ? "On" : "Off", icon: <OptionsIcon />, action: () => setMaskOpen(true) },
            { label: "Database Documentation", hint: "", icon: <ScriptIcon />, action: () => setDocsOpen(true) },
            { label: "C# Code Generator", hint: "", icon: <DesignIcon />, action: () => setGeneratorOpen(true) },
            { label: "Query Performance Monitor", hint: "", icon: <HistoryIcon />, action: () => setMonitor("performance") },
            { label: "Session Manager", hint: "", icon: <ExplorerIcon />, action: () => setMonitor("sessions") },
            { label: "Schema Compare", hint: "", icon: <DesignIcon />, action: () => setCompareOpen(true) },
            { label: "Database Design", hint: "", icon: <DesignIcon />, action: () => openDesign() },
            { label: "sep" },
            { label: "Options...", hint: "", icon: <OptionsIcon />, action: () => setSettingsOpen(true) },
          ]}
        />
        <Menu
          label="Help"
          open={menu === "Help"}
          hot={menu !== null}
          onOpen={() => setMenu(menu === "Help" ? null : "Help")}
          onHover={() => setMenu("Help")}
          onDismiss={() => setMenu(null)}
          items={[
            { label: "Keyboard Shortcuts", hint: "F1", icon: <KeyboardIcon />, action: () => setHelpOpen(true) },
            { label: "sep" },
            { label: "About DBCraft", hint: "", icon: <InfoIcon />, action: () => setAboutOpen(true) },
          ]}
        />
      </div>

      <div className="workspace">
        <nav className="activity" aria-label="Activity bar">
          <button title="Welcome" onClick={() => setWelcomeOpen(true)}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 11 12 3l9 8v10h-7v-7h-4v7H3Z" /></svg></button>
          <button title="New Connection" onClick={() => openConnect(null)}><PlugIcon /></button>
          <button title="Connections" aria-pressed={showExplorer} onClick={() => setShowExplorer(value => !value)}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14a8 3 0 0 0 16 0V5M4 12a8 3 0 0 0 16 0"/></svg>
          </button>
          <button title="New Query (Ctrl+N)" onClick={() => newQuery()}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M14 2H5v20h14V7l-5-5v5h5M9 14h6m-3-3v6" /></svg>
          </button>
          <button title="Open SQL File" onClick={() => void openScriptFile()}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 19V5h7l2 2h8v3M3 19l2-9h17l-2 9H3Z" /></svg>
          </button>
          <button title="Query History" onClick={() => setHistoryOpen(true)}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 5v5h5M3 10a9 9 0 1 1 1 7M12 7v5l4 2" /></svg>
          </button>
          <button title="AI" aria-pressed={askOpen} onClick={() => setAskOpen(value => !value)}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10 4Q11 12 19 13Q11 14 10 22Q9 14 1 13Q9 12 10 4ZM19 2v6m-3-3h6" /></svg>
          </button>
          <button title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"} onClick={toggleTheme}>
            {theme === "dark" ? <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></svg> : <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M21 14A9 9 0 1 1 10 3a9 9 0 0 0 11 11Z" /></svg>}
          </button>
        </nav>
        {showExplorer ? (
          <>
            <ObjectExplorer
              width={explorerWidth}
              current={context ?? (barConnection ? { connectionId: barConnection.id, database: barDatabase } : null)}
              onInsert={insertExplorerName}
              connections={connections}
              filter={filter}
              reloadKey={explorerReload}
              onFilter={setFilter}
              onConnect={() => openConnect()}
              onDisconnect={(id) => void disconnect(id)}
              onRefresh={(id) => void refreshConnection(id)}
              {...objectActions}
              onSelectContext={(connectionId, database) =>
                setContext((current) =>
                  current?.connectionId === connectionId && current.database === database
                    ? current
                    : { connectionId, database },
                )
              }
              onRenameDatabase={(connectionId, database) =>
                setRename({ kind: "database", connectionId, database })
              }
              onCreateDatabase={(connectionId) => setCreateDbId(connectionId)}
              onFullBackup={(connectionId, database) => setFullBackupTarget({ connectionId, database })}
              onShowDetails={(target, activate = true) => {
                if (!activate) {
                  setDetails((current) => current ? target : null);
                  return;
                }
                setDetails(target);
                setDetailsActive(true);
                setDesignActive(false);
                setTableDesignId(null);
              }}
            />
            <div className="splitter-v" onMouseDown={(event) => startDrag("explorer", event)} />
          </>
        ) : null}
        <section className="document">
          {tabs.length === 0 && !details && !designOpen && tableDesigns.length === 0 ? (
            <>
              <div className="doc-tabs"><div className="doc-tab active">Welcome</div></div>
              {welcome}
            </>
          ) : (
            <>
              <div className="doc-tabs">
                {tableDesigns.map((doc) => (
                  <div
                    key={doc.id}
                    className={`doc-tab ${doc.id === tableDesignId ? "active" : ""}`}
                    onMouseDown={(event) => {
                      event.stopPropagation();
                      if (event.button === 1) {
                        event.preventDefault();
                        return;
                      }
                      if (event.button !== 0) return;
                      setTableDesignId(doc.id);
                      setDesignActive(false);
                      setDetailsActive(false);
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      closeTab(doc.id);
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setTableDesignId(doc.id);
                      setDesignActive(false);
                      setDetailsActive(false);
                      setTabMenu({ x: event.clientX, y: event.clientY, id: doc.id });
                    }}
                  >
                    <span style={{ fontWeight: doc.dirty ? 700 : undefined }} title={doc.name ? objectTabTitle(doc.engine, doc.schema, doc.name) : "New Table"}>
                      {doc.name ? objectTabTitle(doc.engine, doc.schema, doc.name) : "New Table"}
                    </span>
                    <EnvironmentTag connection={connections.find(c => c.id === doc.connectionId)} />
                    <button
                      className="close"
                      title="Close"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        closeTab(doc.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                ))}
                {designOpen ? (
                  <div
                    className={`doc-tab ${designActive ? "active" : ""}`}
                    onMouseDown={(event) => {
                      event.stopPropagation();
                      if (event.button === 1) {
                        event.preventDefault();
                        return;
                      }
                      if (event.button !== 0) return;
                      setDesignActive(true);
                      setDetailsActive(false);
                      setTableDesignId(null);
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      closeTab("design");
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setDesignActive(true);
                      setDetailsActive(false);
                      setTableDesignId(null);
                      setTabMenu({ x: event.clientX, y: event.clientY, id: "design" });
                    }}
                  >
                    <span title="Database Design">Database Design</span>
                    <button
                      className="close"
                      title="Close"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        closeTab("design");
                      }}
                    >
                      ×
                    </button>
                  </div>
                ) : null}
                {details ? (
                  <div
                    className={`doc-tab ${detailsActive ? "active" : ""}`}
                    onMouseDown={(event) => {
                      event.stopPropagation();
                      if (event.button === 1) {
                        event.preventDefault();
                        return;
                      }
                      if (event.button !== 0) return;
                      setDetailsActive(true);
                      setDesignActive(false);
                      setTableDesignId(null);
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      closeTab("details");
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setDetailsActive(true);
                      setDesignActive(false);
                      setTableDesignId(null);
                      setTabMenu({ x: event.clientX, y: event.clientY, id: "details" });
                    }}
                  >
                    <span title="Object Explorer Details">Object Explorer Details</span>
                    <EnvironmentTag connection={connections.find(c => c.id === details.connection.id)} />
                    <button
                      className="close"
                      title="Close"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        closeTab("details");
                      }}
                    >
                      ×
                    </button>
                  </div>
                ) : null}
                {tabs.map((tab) => (
                  <div
                    key={tab.id}
                    className={`doc-tab ${!editorLocked && tab.id === activeTabId ? "active" : ""} ${dropTab === tab.id ? "tab-drop" : ""}`}
                    data-query-id={tab.id}
                    onPointerDown={event => {
                      if (event.button !== 0 || (event.target as Element).closest("button")) return;
                      tabDrag.current = { id: tab.id, x: event.clientX };
                      event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerMove={event => {
                      const drag = tabDrag.current;
                      if (!drag || Math.abs(drag.x - event.clientX) < 5) return;
                      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-query-id]")?.dataset.queryId;
                      setDropTab(target && tabs.some(t => t.id === target && !!t.pinned === !!tab.pinned) ? target : null);
                    }}
                    onPointerUp={event => {
                      const drag = tabDrag.current;
                      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-query-id]")?.dataset.queryId;
                      if (drag && target && Math.abs(event.clientX - drag.x) >= 5) setTabs(current => moveTab(current, drag.id, target));
                    }}
                    onLostPointerCapture={() => { tabDrag.current = null; setDropTab(null); }}
                    onMouseDown={(event) => {
                      event.stopPropagation();
                      if (event.button === 1) {
                        event.preventDefault();
                        return;
                      }
                      if (event.button !== 0) return;
                      setDetailsActive(false);
                      setDesignActive(false);
                      setTableDesignId(null);
                      selectQuery(tab.id);
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      event.stopPropagation();
                      closeTab(tab.id);
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setDetailsActive(false);
                      setDesignActive(false);
                      setTableDesignId(null);
                      selectQuery(tab.id);
                      setTabMenu({ x: event.clientX, y: event.clientY, id: tab.id });
                    }}
                  >
                    {tab.pinned && <button className="pin-mark" title="Unpin Tab" onClick={() => setTabs(current => togglePin(current, tab.id))}>
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M5 1h6v2h-1v4l3 3v1H9l-1 5-1-5H3v-1l3-3V3H5z" /></svg>
                    </button>}
                    <span title={tab.filePath || tab.title}>{tab.previousTarget && !tab.connectionId && "Offline / " + tab.previousTarget + " / "}{tab.sql !== tab.savedSql && "\u25cf "}{tab.title}{tab.database && " / " + tab.database}{tab.transaction && " / TX " + new Date(tab.transaction.started).toLocaleTimeString()}</span>
                    <EnvironmentTag connection={connections.find(c => c.id === tab.connectionId)} />
                    <button
                      className="close"
                      title="Close"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        closeTab(tab.id);
                      }}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              {!editorLocked && (
                <div className="toolbar">
                  <button className="tool more-commands" title="More commands (Ctrl+Shift+P)" onClick={openPalette}>•••</button>
                  {activeTab?.transaction ? <>
                    <button className="tool" disabled={activeTab.running || activeTab.changingTransaction} onClick={() => void changeTransaction(activeTab, "commit")}>Commit</button>
                    <button className="tool" disabled={activeTab.running || activeTab.changingTransaction} onClick={() => void changeTransaction(activeTab, "rollback")}>Rollback</button>
                  </> : <button className="tool" disabled={!activeTab || activeTab.running || activeTab.changingTransaction || !activeConnection || activeConnection.readOnly || unavailable}
                    onClick={() => activeTab && void changeTransaction(activeTab, "begin")}>Begin</button>}
                  {activeTab?.running ? (
                    <button className="tool stop" title="Cancel executing query (Esc)" disabled={editorLocked} onMouseDown={(event) => event.preventDefault()} onClick={() => void cancelQuery()}>
                      <StopIcon />
                      <span>{activeTab.cancelling ? "Cancelling..." : "Cancel"}</span>
                    </button>
                  ) : (
                    <button className="tool primary" title="Execute (F5). Runs the highlighted text, or the whole script when nothing is selected." disabled={editorLocked || !activeTab || unavailable} onMouseDown={(event) => event.preventDefault()} onClick={() => void runQuery()}>
                      <PlayIcon />
                      <span>Run</span>
                    </button>
                  )}
                  <button className="tool" title="Parse (Ctrl+F5). Checks the highlighted text, or the whole script when nothing is selected." disabled={editorLocked || !activeTab || activeTab.running || unavailable} onMouseDown={(event) => event.preventDefault()} onClick={() => void parseQuery()}>
                    <CheckIcon />
                  </button>
                  <button className="tool" title="Format SQL (Shift+Alt+F)" disabled={editorLocked || !activeTab} onClick={() => formatQuery()}>
                    <FormatIcon />
                  </button>
                  <span className="tool-sep" />
                  <select
                    className="conn-select"
                    value={detailsConnection ? detailsConnection.id : activeTab?.connectionId ?? ""}
                    title={activeTab?.transaction ? "Finish the transaction before changing connection" : undefined}
                    disabled={!activeTab || activeTab.running || !!activeTab.transaction || activeTab.changingTransaction}
                    onChange={(event) => {
                      if (!activeTab) return;
                      const connection = connections.find((item) => item.id === event.target.value);
                      patchTab(activeTab.id, {
                        connectionId: connection?.id ?? null,
                        database: connection?.database ?? "",
                      });
                    }}
                  >
                    <option value="">Not connected</option>
                    {connections.map((connection) => (
                      <option key={connection.id} value={connection.id}>
                        {connection.name} ({engineLabel(connection.engine)})
                      </option>
                    ))}
                  </select>
                  <select
                    className="db-select"
                    value={barDatabase}
                    title={activeTab?.transaction ? "Finish the transaction before changing database" : undefined}
                    disabled={!barConnection || barConnection.offline || activeTab?.running || !!activeTab?.transaction || activeTab?.changingTransaction}
                    onChange={(event) => activeTab && !editorLocked && patchTab(activeTab.id, { database: event.target.value })}
                  >
                    {(barConnection?.databases ?? []).map((database) => (
                      <option key={database} value={database}>
                        {database}
                      </option>
                    ))}
                    {barDatabase && !barConnection?.databases.includes(barDatabase) ? (
                      <option disabled value={barDatabase}>{barDatabase} (unavailable)</option>
                    ) : null}
                  </select>
                </div>
              )}
              {tableDesigns.map((doc) => (
                <div key={doc.id} style={{ display: doc.id === tableDesignId ? "flex" : "none", flex: 1, minHeight: 0, minWidth: 0 }}>
                <TableDesigner
                  connectionId={doc.connectionId}
                  engine={doc.engine}
                  database={doc.database}
                  schema={doc.schema}
                  name={doc.name}
                  active={doc.id === tableDesignId}
                  onDirtyChange={(dirty) => setTableDesigns((current) => {
                    if (Boolean(current.find((item) => item.id === doc.id)?.dirty) === dirty) return current;
                    return current.map((item) => item.id === doc.id ? { ...item, dirty } : item);
                  })}
                  onSaved={(schema, name) => {
                    setTableDesigns((current) =>
                      current.map((item) => (item.id === doc.id ? { ...item, schema, name, dirty: false } : item)),
                    );
                    setExplorerReload((value) => value + 1);
                    if (details?.connection.id === doc.connectionId && details.database === doc.database) {
                      void listObjects(doc.connectionId, doc.database).then(objects => {
                        setDetails(current => current === details ? { ...current, objects: objects.filter(o => o.kind === current.folder) } : current);
                      }).catch(reason => showFailure(errorText(reason)));
                    }
                  }}
                />
                </div>
              ))}
              {activeTableDesign ? null : designOpen && designActive ? (
                <DiagramDesigner
                  connections={connections}
                  onSaveMigration={saveSqlFile}
                  dbml={designDbml}
                  engine={designEngine}
                  theme={theme}
                  onDbml={setDesignDbml}
                  onEngine={setDesignEngine}
                  onSaveFile={(fileName, contents) =>
                    saveFile(fileName, contents, { name: "Database design", extensions: ["dbdesign"] })
                  }
                  onExport={(name, bytes, extension) => saveFile(name, bytes, { name: "Diagram", extensions: [extension] })}
                  onOpenFile={openTextFile}
                  onImplement={(sql) => {
                    const current = tabs.find((tab) => tab.id === activeTabId);
                    const connection = connections.find((item) => item.id === current?.connectionId) ?? connections[0] ?? null;
                    openTab(connection?.id ?? null, connection?.database ?? "", sql, "CreateSchema.sql");
                  }}
                />
              ) : details && detailsActive ? (
                <DetailsPane
                  key={JSON.stringify([details.connection.id, details.database, details.folder])}
                  target={details}
                  onScript={selection => setScriptJob({ connectionId: details.connection.id, database: details.database, object: null, selection, preset: "schema" })}
                  onRename={(object, name) => applyRename({
                    kind: object.kind === "procedure" ? "procedure" : "table", objectKind: object.kind,
                    connectionId: details.connection.id, database: details.database, schema: object.schema, name: object.name,
                  }, name)}
                  actions={objectActions}
                />
              ) : (
              <div className="editor-wrap" data-split={split?.direction}>
                {tabs.map((tab) => (
                  <div key={tab.id}
                    className={`editor-layer ${!editorLocked && (split ? tab.id === split.first || tab.id === split.second : tab.id === activeTabId) ? "" : "hidden"}`}
                    data-slot={tab.id === split?.first ? "first" : tab.id === split?.second ? "second" : undefined}
                    data-focused={tab.id === activeTabId}
                    onPointerDownCapture={() => { if (tab.id !== activeRef.current) selectQuery(tab.id); }}
                    onFocusCapture={() => { if (tab.id !== activeRef.current) selectQuery(tab.id); }}>
                    {split && (tab.id === split.first || tab.id === split.second) && (
                      <div className="pane-caption">
                        <span title={tab.title}>{tab.title}</span>
                        <strong>{connections.find(c => c.id === tab.connectionId)?.name || "Disconnected"} / {tab.database || "Default"}</strong>
                        <EnvironmentTag connection={connections.find(c => c.id === tab.connectionId)} />
                        <button title="Single Editor (keep both tabs)" aria-label="Single Editor" onClick={() => { selectQuery(tab.id); setSplit(null); }}>
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"><rect x="2" y="2" width="12" height="12"/><path d="M2 5h12"/></svg>
                        </button>
                      </div>
                    )}
                    <Editor
                      language="sql"
                      theme={sqlEditorTheme(theme)}
                      value={tab.sql}
                      beforeMount={beforeMount}
                      onChange={(value) => patchTab(tab.id, { sql: value ?? "" })}
                      onMount={(editor, monaco) => {
                        editor.addCommand(monaco.KeyCode.F12, () => goToDefinition(tab.id));
                        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyR, () => refreshCatalog(n => n + 1));
                        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => void runRef.current(false, "current"));
                        editors.current.set(tab.id, editor);
                        if (tab.line > 1 || tab.column > 1) {
                          editor.setPosition({ lineNumber: tab.line, column: tab.column });
                          editor.revealLineInCenter(tab.line);
                        }
                        const unbindHistory = bindEditorHistory(editor);
                        editor.onDidDispose(unbindHistory);
                        const model = editor.getModel();
                        const engine = connectionsRef.current.find((item) => item.id === tab.connectionId)?.engine;
                        if (model && engine) bindModelEngine(model, engine);
                        const relayout = () => {
                          const parent = editor.getContainerDomNode().parentElement;
                          if (parent && parent.clientWidth > 0 && parent.clientHeight > 0) {
                            editor.layout({ width: parent.clientWidth, height: parent.clientHeight });
                          }
                        };
                        relayout();
                        requestAnimationFrame(relayout);
                        const parent = editor.getContainerDomNode().parentElement;
                        const observer = parent ? new ResizeObserver(() => relayout()) : null;
                        if (parent && observer) observer.observe(parent);
                        editor.onDidDispose(() => observer?.disconnect());
                        editor.onDidChangeCursorPosition((event) => {
                          patchTab(tab.id, { line: event.position.lineNumber, column: event.position.column });
                        });
                      }}
                      options={{
                        fontFamily: "Cascadia Code, Consolas, Liberation Mono, monospace",
                        fontSize: size + 1,
                        fontLigatures: true,
                        minimap: { enabled: false },
                        scrollBeyondLastLine: false,
                        smoothScrolling: true,
                        cursorSmoothCaretAnimation: "on",
                        cursorBlinking: "smooth",
                        mouseWheelZoom: true,
                        wordWrap: "on",
                        automaticLayout: true,
                        tabSize: 4,
                        insertSpaces: true,
                        padding: { top: 8, bottom: 8 },
                        renderLineHighlight: "all",
                        overviewRulerLanes: 0,
                        hideCursorInOverviewRuler: true,
                        scrollbar: { verticalScrollbarSize: 12, horizontalScrollbarSize: 12 },
                        folding: true,
                        foldingHighlight: true,
                        matchBrackets: "always",
                        autoClosingBrackets: "always",
                        autoClosingQuotes: "always",
                        bracketPairColorization: { enabled: true },
                        guides: { bracketPairs: true, indentation: true },
                        stickyScroll: { enabled: true },
                        snippetSuggestions: "top",
                        tabCompletion: "on",
                        wordBasedSuggestions: "off",
                        suggestOnTriggerCharacters: true,
                        acceptSuggestionOnEnter: "on",
                        quickSuggestions: { other: true, comments: false, strings: false },
                        suggest: {
                          preview: true,
                          showSnippets: true,
                          showFunctions: true,
                          showFields: true,
                          filterGraceful: false,
                          matchOnWordStartOnly: true,
                        },
                        renderWhitespace: "selection",
                      }}
                    />
                  </div>
                ))}
              </div>
              )}
              {editorLocked ? null : <div className="splitter-h" onMouseDown={(event) => startDrag("results", event)} />}
              {editorLocked ? null : (
                <div style={{ height: resultsHeight, display: "flex", minHeight: 0 }}>
                  {activeTab ? (
                    <div style={{ flex: 1, minWidth: 0, display: "flex" }}>
                      <ResultsPane
                        key={JSON.stringify(maskNames)}
                        resultSets={visibleResults}
                        messages={masking ? [{ level: "info", text: "Server messages hidden by Data Masking." }] : activeTab.messages}
                        activePane={activeTab.activePane}
                        running={activeTab.running}
                        elapsedMs={
                          activeTab.running && activeTab.runStartedAt != null
                            ? Math.max(0, Math.round((clock || Date.now()) - activeTab.runStartedAt))
                            : activeTab.elapsedMs
                        }
                        onCancel={() => void cancelQuery()}
                        onPane={(pane) => patchTab(activeTab.id, { activePane: pane })}
                        engine={activeTab.resultEngine ?? activeConnection?.engine}
                        onExport={exportResults}
                      />
                    </div>
                  ) : null}
                </div>
              )}
            </>
          )}
        </section>
        {askOpen && masking ? <aside className="ai-pane" style={{ width: aiWidth }}><p>AI is unavailable while column masking is active.</p><button onClick={() => setAskOpen(false)}>Close</button></aside> : askOpen ? (
          <>
            <div className="splitter-v" role="separator" aria-orientation="vertical" aria-label="Resize AI" onMouseDown={(event) => startDrag("ai", event)} />
            <AskDialog
              width={aiWidth}
              key={JSON.stringify([askConnection?.id, barDatabase, settingsOpen, activeTabId, tableDesignId, editorLocked])}
              connection={askConnection}
              database={barDatabase}
              onClose={() => setAskOpen(false)}
              capture={() => {
                if (!activeTabId || editorLocked) return;
                const editor = editors.current.get(activeTabId);
                const model = editor?.getModel();
                const range = editor?.getSelection();
                if (!editor || !model || !range || range.isEmpty()) return;
                const version = model.getVersionId();
                const text = model.getValueInRange(range);
                return { text, line: range.startLineNumber, replace(next: string) {
                  if (activeRef.current !== activeTabId || editors.current.get(activeTabId) !== editor ||
                      editor.getModel() !== model || model.getVersionId() !== version)
                    throw new Error("Query changed. Select SQL and preview again.");
                  editor.pushUndoStop();
                  if (!editor.executeEdits("assistant", [{ range, text: next }])) throw new Error("Could not replace the selection.");
                  editor.pushUndoStop();
                  editor.focus();
                }};
              }}
              onOpen={(sql) => {
                if (askConnection && barDatabase) openTab(askConnection.id, barDatabase, sql, "Ask");
              }}
              onAsk={async ({ question, schema, provider, baseUrl, model }) => {
                if (!askConnection || !barDatabase) throw new Error("Choose a database first.");
                return askSql(engineLabel(askConnection.engine), barDatabase, schema, question, { provider, baseUrl, model });
              }}
            />
          </>
        ) : null}
      </div>

      <footer className="status-bar" data-environment={barConnection?.environment}>
        {masking && <button className="status-cancel" title={maskError || "Configure column masking"} onClick={() => setMaskOpen(true)}>{maskError ? "Masking error · results hidden" : maskNames ? "Masked: " + maskNames.length : "Checking masking…"}</button>}
        {barConnection && <span>{barConnection.environment || "Unspecified"}{barConnection.readOnly ? " / Read only" : ""}</span>}
        {barConnection?.offline && <button className="status-cancel" title={barConnection.connectionError} onClick={() => void refreshConnection(barConnection.id)}>Offline / Reconnect</button>}
        {activeTab?.running ? (
          <span className="executing">
            <span className="executing-spinner" aria-hidden="true" />
            <span>
              {activeTab.cancelling ? "Cancelling..." : "Executing..."}
              {activeTab.runStartedAt != null
                ? ` ${Math.max(0, Math.round((clock || Date.now()) - activeTab.runStartedAt)).toLocaleString()} ms`
                : ""}
            </span>
            <button className="status-cancel" type="button" onClick={() => void cancelQuery()}>
              Cancel
            </button>
          </span>
        ) : (
          <LoadingIndicator fallback={<span>{notice || "Ready"}</span>} />
        )}
        <span>
          {barConnection
            ? `${engineLabel(barConnection.engine)} | ${barConnection.host}`
            : "No connection"}
        </span>
        <span>{barDatabase || "no database"}</span>
        <span className="right">
          <span>
            {activeTab?.running && activeTab.runStartedAt != null
              ? `${Math.max(0, Math.round((clock || Date.now()) - activeTab.runStartedAt)).toLocaleString()} ms`
              : activeTab?.elapsedMs != null
                ? `${activeTab.elapsedMs} ms`
                : ""}
          </span>
          <span title="Refresh catalog: Ctrl+Shift+R">{catalogStatus}</span>
          <span>{activeTab?.resultTarget}</span>
          <span>{activeTab && !activeTab.running ? `${rowCount.toLocaleString()} rows` : ""}</span>
          <span>
            Ln {activeTab?.line ?? 1}, Col {activeTab?.column ?? 1}
          </span>
        </span>
      </footer>

      {connectOpen ? (
        <ConnectDialog
          selectedId={connectSelection}
          initialError={connectError}
          onCancel={cancelConnect}
          onProfilesChanged={setRecent}
          onConnect={handleConnect}
        />
      ) : null}
      {createDbId ? (
        <CreateDatabaseDialog
          connectionId={createDbId}
          connection={connections.find((connection) => connection.id === createDbId)!}
          onCancel={() => setCreateDbId(null)}
          onCreated={(databases) => {
            const id = createDbId;
            setConnections((current) =>
              current.map((connection) => (connection.id === id ? { ...connection, databases, offline: false, connectionError: undefined } : connection)),
            );
            setExplorerReload((value) => value + 1);
            setCreateDbId(null);
            showNotice("Database created.");
          }}
        />
      ) : null}
      {fullBackupTarget && !masking ? (
        <FullBackupDialog {...fullBackupTarget} server={connections.find(c => c.id === fullBackupTarget.connectionId)?.host ?? fullBackupTarget.connectionId}
          onCancel={() => setFullBackupTarget(null)}
          onCompleted={(path) => { setFullBackupTarget(null); showNotice(`Full backup saved on SQL Server: ${path}`); }} />
      ) : null}
      {dropTarget && (
        <DropObjectDialog
          target={dropTarget}
          onCancel={() => setDropTarget(null)}
          onConfirm={async (sql) => {
            const { connection, database, object } = dropTarget;
            if (object.kind === "table" && tableDesigns.some(doc =>
              doc.connectionId === connection.id && doc.database === database &&
              doc.schema === object.schema && doc.name === object.name
            )) throw new Error("Close this table's designer before deleting it.");
            const response = await executeSql(connection.id, database, sql);
            const problem = response.messages.find(message => message.level === "error" || message.level === "warn");
            if (problem) throw new Error(problem.text);
            setDetails(current => current && current.connection.id === connection.id &&
              current.database === database && current.folder === object.kind
              ? { ...current, objects: current.objects.filter(item =>
                  item.schema !== object.schema || item.name !== object.name) }
              : current);
            setExplorerReload(value => value + 1);
            setDropTarget(null);
            showNotice(`Deleted ${object.name} from ${database}.`);
          }}
        />
      )}
      {rename ? (
        <RenameDialog
          title={rename.kind === "database" ? "Rename Database" : rename.kind === "procedure" ? "Rename Stored Procedure" : rename.objectKind === "table" ? "Rename Table" : "Rename"}
          label="New name"
          current={rename.kind === "database" ? rename.database : rename.name}
          onCancel={() => setRename(null)}
          onSubmit={(name) => applyRename(rename, name)}
        />
      ) : null}
      {scriptJob && !masking ? (
        <ScriptDialog
          key={JSON.stringify([scriptJob.connectionId, scriptJob.database])}
          server={connections.find(c => c.id === scriptJob.connectionId)?.host ?? scriptJob.connectionId}
          connectionId={scriptJob.connectionId}
          database={scriptJob.database}
          engine={connections.find((item) => item.id === scriptJob.connectionId)?.engine ?? "postgres"}
          selection={scriptJob.selection}
          object={scriptJob.object}
          preset={scriptJob.preset}
          onCancel={() => setScriptJob(null)}
          onSave={saveSqlFile}
          onOpen={(sql, name) => {
            openTab(scriptJob.connectionId, scriptJob.database, sql, name);
            setScriptJob(null);
          }}
        />
      ) : null}
      {dropActive ? <div className="drop-hint">Drop SQL script to open in a new query tab</div> : null}
      {exportProgress && <div className="overlay front result-export" onKeyDown={e => {
        e.stopPropagation();
        if (e.key === "Escape" && !exportProgress.committing) exportControl.current?.abort();
      }}>
        <div className="dialog" role="dialog" aria-label="Export results">
          <div className="dialog-title">Export results</div>
          <div className="dialog-body">
            <p role="status">{exportProgress.label}</p>
            <progress style={{width:"100%"}} max={100} value={exportProgress.percent || undefined} />
          </div>
          <div className="dialog-actions">
            <button autoFocus disabled={exportProgress.committing} onClick={() => exportControl.current?.abort()}>Cancel</button>
          </div>
        </div>
      </div>}
      {plan && <PlanDialog {...plan} close={() => setPlan(null)} />}
      {definitionChoices.length > 0 && <div className="overlay front" onKeyDown={e => {
        if (e.key === "Escape") setDefinitionChoices([]);
      }}>
        <div className="dialog" role="dialog" aria-label="Select definition">
          <div className="dialog-title">Select definition</div>
          <div className="dialog-body" style={{ maxHeight: "60vh", overflow: "auto" }}>
            {definitionChoices.map((choice,i) => <button key={i} style={{display:"block"}} onClick={choice.open}>{choice.label}</button>)}
          </div>
          <div className="dialog-actions"><button autoFocus onClick={() => setDefinitionChoices([])}>Cancel</button></div>
        </div>
      </div>}
      {closePrompt && <div className="overlay front" onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape") closePrompt.decide("cancel");
      }}>
        <div className="dialog" role="alertdialog" aria-label="Save changes">
          <div className="dialog-title">Save changes before closing?</div>
          <div className="dialog-body">{closePrompt.scripts.map(t => <div key={t.id}>{t.filePath || t.title}</div>)}</div>
          <div className="dialog-actions">
            <button onClick={() => closePrompt.decide("save")}>Save</button>
            <button onClick={() => closePrompt.decide("discard")}>Discard</button>
            <button autoFocus onClick={() => closePrompt.decide("cancel")}>Cancel</button>
          </div>
        </div>
      </div>}
      {historyOpen && !masking ? (
        <HistoryDialog
          version={historyVersion}
          onClose={() => setHistoryOpen(false)}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenQuery={entry => {
            const matches = connections.filter(c => !c.offline && c.engine === entry.engine &&
              c.host + ":" + c.port === entry.server && c.username === entry.account &&
              c.databases.includes(entry.databaseName));
            const connection = matches.length === 1 ? matches[0] : null;
            openTab(connection?.id ?? null, entry.databaseName, entry.sql);
            setHistoryOpen(false);
            if (!connection) showNotice("Select a connection before running. Original: " + entry.server + " / " + entry.databaseName);
          }}
          onExport={(format, detail: HistoryDetail) => void exportSets(format, detail.resultSets, "history")}
          onClear={() => void clearSavedHistory()}
          onRollback={(detail) => rollbackSaved(detail)}
        />
      ) : null}
      {restorePreview && <div className="overlay front" onKeyDown={e => {
        if (e.key === "Escape") { e.stopPropagation(); restorePreview.decide(false); }
      }}>
        <div role="alertdialog" aria-label="Review restore" className="dialog" style={{ width: "min(960px, 92vw)" }}>
          <div className="dialog-title">Restore rows &middot; {restorePreview.target}</div>
          <div className="dialog-body" style={{ maxHeight: "65vh", overflow: "auto", userSelect: "text" }}>
            <p>Restoring replaces current values, including newer edits. Compare both sets before confirming.</p>
            {restorePreview.detail.backups.filter(b => !b.rolledBack).reverse().map((backup, i) =>
              <details key={i} open>
                <summary>{backup.tableName} / {backup.rowCount} rows</summary>
                <pre>{JSON.stringify(backup.columns)}{"\n"}Current:{"\n"}{restorePreview.current[i]?.rows.map(row => JSON.stringify(row)).join("\n") || "No rows"}
                  {"\n"}Restore to:{"\n"}{backup.rows.map(row => JSON.stringify(row)).join("\n")}</pre>
              </details>)}
          </div>
          <div className="dialog-actions">
            <button autoFocus onClick={() => restorePreview.decide(false)}>Cancel</button>
            <button className="danger" onClick={() => restorePreview.decide(true)}>Restore reviewed rows</button>
          </div>
        </div>
      </div>}
      {settingsOpen ? (
        <SettingsDialog connections={connections}
          onClose={() => setSettingsOpen(false)}
          onSaved={(message) => {
            setHistoryVersion((value) => value + 1);
            showNotice(message);
          }}
        />
      ) : null}
      {helpOpen ? <HelpDialog onClose={() => setHelpOpen(false)} /> : null}
      {notice && <div className="studio-toast" role="status">{notice}</div>}
      {failure && !editorLocked && <aside className="studio-error" role="alert">
        <button aria-label="Dismiss error" onClick={() => showFailure("")}>×</button>
        <details><summary>Operation failed — details</summary><pre>{failure}</pre>
          <button onClick={() => void navigator.clipboard.writeText(failure)}>Copy details</button>
        </details>
      </aside>}
      {welcomeOpen && <div className="overlay front" onMouseDown={() => setWelcomeOpen(false)}
        onKeyDown={e => { e.stopPropagation(); if (e.key === "Escape") setWelcomeOpen(false); }}>
        <section className="dialog" role="dialog" aria-modal="true" aria-label="Welcome" onMouseDown={e => e.stopPropagation()}>
          <button autoFocus aria-label="Close" onClick={() => setWelcomeOpen(false)}>×</button>
          {welcome}
        </section>
      </div>}
      {palette && <CommandPalette close={closePalette} commands={[
        { scope: "Tools", label: "SQL Snippets", description: "Manage local SQL templates", run: () => setSnippetsOpen(true) },
        { scope: "Tools", label: "Data Masking", description: "Hide sensitive result columns", run: () => setMaskOpen(true) },
        { scope: "Tools", label: "Database Documentation", description: "Preview and export catalog metadata as HTML", run: () => setDocsOpen(true) },
        { scope: "Tools", label: "C# Code Generator", description: "Create an entity or DTO from table metadata", run: () => setGeneratorOpen(true) },
        ...templates.map(t => ({ scope: "Snippet", label: t.label + " · " + engineLabel(t.engine), description: t.detail,
          reason: editorLocked || !activeTab ? "Open a query first" : activeConnection?.engine !== t.engine ? "Requires " + engineLabel(t.engine) : undefined,
          run: () => insertQuerySnippet(t.insertText) })),
        { scope: "File", label: "New Connection", description: "Connect to a database server", run: () => openConnect(null) },
        { scope: "File", label: "New Query", shortcut: "Ctrl+N", description: "Open a SQL editor", run: () => newQuery() },
        { scope: "File", label: "Open SQL File", description: "Load a script from disk", run: () => void openScriptFile() },
        { scope: "File", label: "Save Script", shortcut: "Ctrl+S", description: "Save the active query", reason: editorLocked || !activeTab ? "Open a query first" : undefined, run: () => activeTab && void saveScript(activeTab) },
        { scope: "Query", label: "Execute", shortcut: "F5", description: "Run the current SQL", reason: editorLocked || !activeTab ? "Open a query first" : activeTab.running ? "Query is running" : !activeConnection || activeConnection.offline ? "Connect to a server first" : undefined, run: () => void runRef.current() },
        { scope: "View", label: "Query History", description: "Browse previous queries", run: () => setHistoryOpen(true) },
        { scope: "View", label: "AI Assistant", description: "Toggle assistant panel", run: () => setAskOpen(!askOpen) },
        { scope: "View", label: "Toggle theme", description: "Switch light and dark modes", run: toggleTheme },
        { scope: "View", label: "Toggle density", description: "Switch compact and normal spacing", run: () => setCompact(!compact) },
        { scope: "Help", label: "Shortcuts", shortcut: "F1", description: "Show keyboard shortcuts", run: () => setHelpOpen(true) },
        { scope: "Help", label: "About", description: "Check for updates", run: () => setAboutOpen(true) },
      ]} />}
      {dataCompare && !masking && <DataCompareDialog key={JSON.stringify(connections.map(c => [c.id, c.host, c.port, c.database, c.databases, c.offline]))} connections={connections} close={() => setDataCompare(false)}
        save={(name, text) => saveFile(name, text, { name: "Synchronization", extensions: [name.endsWith(".sql") ? "sql" : "json"] })} />}
      {snippetsOpen && <SnippetDialog items={templates} update={setTemplates} close={() => setSnippetsOpen(false)}
        engine={editorLocked || !activeTab ? undefined : activeConnection?.engine} insert={insertQuerySnippet} />}
      {maskOpen && <MaskingDialog names={maskNames ?? []}
        columns={activeTab?.resultSets.flatMap(s => s.columns).filter(Boolean) ?? []}
        save={saveMask} close={() => setMaskOpen(false)} />}
      {masking && (historyOpen || scriptJob || fullBackupTarget || dataCompare || monitor === "performance") &&
        <div className="overlay front" onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); e.currentTarget.querySelector("button")?.click(); } }}>
          <section className="dialog small" role="alertdialog" aria-label="Data Masking">
            <div className="dialog-body">This tool cannot guarantee column masking and is unavailable while masking is active.</div>
            <div className="dialog-actions"><button autoFocus onClick={() => {
              setHistoryOpen(false); setScriptJob(null); setFullBackupTarget(null); setDataCompare(false); setMonitor(null);
            }}>Close</button></div>
          </section>
        </div>}
      {docsOpen && <DocumentationDialog connections={connections} close={() => setDocsOpen(false)}
        save={html => saveFile("DatabaseDocumentation.html", html, { name: "HTML documentation", extensions: ["html"] })} />}
      {generatorOpen && <CodeGeneratorDialog connections={connections} close={() => setGeneratorOpen(false)}
        save={(name, text) => saveFile(name, text, { name: "C# source", extensions: ["cs"] })} />}
      {monitor && (!masking || monitor === "sessions") && <MonitorDialog mode={monitor} connections={connections} initial={barConnection} database={barDatabase} close={() => setMonitor(null)} />}
      {compareOpen && <SchemaCompareDialog connections={connections} close={() => setCompareOpen(false)}
        save={contents => saveFile("SchemaCompare.json", contents, { name: "Schema report", extensions: ["json"] })} />}
      {aboutOpen && <AboutDialog onClose={() => setAboutOpen(false)}
        onHelp={() => { setAboutOpen(false); setHelpOpen(true); }} />}
      {tabMenu ? (
        <div
          className="context-menu"
          style={{ left: Math.max(0, Math.min(tabMenu.x, window.innerWidth - 235)), top: Math.max(0, Math.min(tabMenu.y, window.innerHeight - 300)), maxHeight: "95vh", overflowY: "auto" }}
          onMouseDown={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          {menuQuery && <>
            <button onClick={() => { setTabs(current => togglePin(current, menuQuery.id)); setTabMenu(null); }}>{menuQuery.pinned ? "Unpin Tab" : "Pin Tab"}</button>
            <button onClick={() => { duplicateQuery(menuQuery); setTabMenu(null); }}>Duplicate Tab</button>
            <button onClick={() => { splitQuery(menuQuery, "right"); setTabMenu(null); }}>Split Right</button>
            <button onClick={() => { splitQuery(menuQuery, "down"); setTabMenu(null); }}>Split Down</button>
            {split && <button onClick={() => { setSplit(null); setTabMenu(null); }}>Single Editor</button>}
          </>}
          <button
            onClick={() => {
              const id = tabMenu.id;
              setTabMenu(null);
              closeTab(id);
            }}
          >
            <span className="menu-label"><span className="menu-ico"><CloseIcon /></span><span>Close</span></span>
          </button>
          <button
            onClick={() => {
              setTabMenu(null);
              closeTabs(null);
            }}
          >
            <span className="menu-label"><span className="menu-ico"><CloseAllIcon /></span><span>Close All</span></span>
          </button>
          <button
            disabled={tabs.length + (details ? 1 : 0) + (designOpen ? 1 : 0) + tableDesigns.length < 2}
            onClick={() => {
              const id = tabMenu.id;
              setTabMenu(null);
              closeTabs(id);
            }}
          >
            <span className="menu-label"><span className="menu-ico"><CloseIcon /></span><span>Close All But This</span></span>
          </button>
        </div>
      ) : null}
    </div></RowHeight.Provider>
  );
}

function Menu(props: {
  label: string;
  open: boolean;
  hot: boolean;
  onOpen: () => void;
  onHover: () => void;
  onDismiss: () => void;
  items: Array<{ label: string; hint?: string; disabled?: boolean; icon?: React.ReactNode; action?: () => void }>;
}) {
  return (
    <div className={`menu-item ${props.open ? "open" : ""}`} onMouseDown={(event) => event.stopPropagation()}>
      <button
        onClick={() => props.onOpen()}
        onMouseEnter={() => {
          if (props.hot) props.onHover();
        }}
      >
        {props.label}
      </button>
      {props.open ? (
        <div className="menu-pop">
          {props.items.map((item, index) =>
            item.label === "sep" ? (
              <div key={index} className="menu-sep" />
            ) : (
              <button
                key={item.label}
                disabled={item.disabled}
                onClick={() => {
                  props.onDismiss();
                  item.action?.();
                }}
              >
                <span className="menu-label">
                  <span className="menu-ico">{item.icon}</span>
                  <span>{item.label}</span>
                </span>
                <span className="hint">{item.hint}</span>
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

function EnvironmentTag({ connection }: { connection?: Connection }) {
  if (!connection) return null;
  return <small className="environment-tag" data-environment={connection.environment}>
    {connection.environment || "Unspecified"}{connection.readOnly && " / RO"}{connection.offline && " / Offline"}
  </small>;
}

function targetAvailable(tab: QueryTab, connection?: Connection | null) {
  return !!connection && !connection.offline && (!tab.database || connection.databases.includes(tab.database));
}

const connectionFailure = /connection (?:lost|(?:is )?closed|reset|refused|aborted|timed out)|broken (?:pipe|connection)|server (?:closed the connection|has gone away)|network is unreachable|not connected|communication link failure|unexpected eof|10051|10053|10054|10060|10061|10065/i;
