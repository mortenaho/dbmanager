import { readTemplates } from "./templates";
import type { Monaco } from "@monaco-editor/react";
import type { editor, Position, languages, CancellationToken } from "monaco-editor";
import { format, type SqlLanguage } from "sql-formatter";
import type { EngineKind } from "../types";
import { scriptRoutine } from "../api";
import {
  buildSqlSuggestions,
  callAt,
  editorReferences,
  parameterDefaults,
  completionDatabases,
  emptyCatalog,
  SQL_SNIPPETS,
  sqlFunctions,
  sqlSnippets,
  type SqlCatalog,
  type SqlSuggestion,
} from "./complete";

export { emptyCatalog, SQL_SNIPPETS, sqlSnippets, type SqlCatalog };

let catalog: SqlCatalog = emptyCatalog("postgres");
const engines = new WeakMap<editor.ITextModel, EngineKind>();
let registered = false;
let loadDatabase: ((database: string) => Promise<SqlCatalog>) | undefined;
let pending = new Map<string, Promise<void>>();
const defaultsByCatalog = new WeakMap<SqlCatalog, Map<string, Promise<Map<string, string>>>>();

export function setSqlCatalog(next: SqlCatalog, loader?: (database: string) => Promise<SqlCatalog>) {
  catalog = next;
  loadDatabase = loader;
  pending = new Map();
}

export function bindModelEngine(model: editor.ITextModel, engine: EngineKind) {
  engines.set(model, engine);
}

export function executionSql(
  codeEditor: editor.IStandaloneCodeEditor | undefined,
  documentSql: string,
): { sql: string; selected: boolean } {
  const model = codeEditor?.getModel();
  const selection = codeEditor?.getSelection();
  if (!model || !selection || selection.isEmpty()) return { sql: documentSql, selected: false };
  const text = model.getValueInRange(selection);
  return { sql: text, selected: true };
}

export function formatSql(sql: string, engine: EngineKind): string {
  if (!sql.trim()) return sql;
  const language: SqlLanguage = engine === "mssql" ? "transactsql" : engine === "mysql" ? "mysql" : "postgresql";
  try {
    return format(sql, {
      language,
      keywordCase: "upper",
      functionCase: "upper",
      indentStyle: "standard",
      tabWidth: 4,
      logicalOperatorNewline: "before",
      linesBetweenQueries: 1,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not format this SQL. ${message}`);
  }
}

export function bindEditorHistory(codeEditor: editor.IStandaloneCodeEditor): () => void {
  const node = codeEditor.getDomNode();
  if (!node) return () => undefined;
  const onKeyDown = (event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    const undo = event.code === "KeyZ" && !event.shiftKey;
    const redo = (event.code === "KeyY" && !event.shiftKey) || (event.code === "KeyZ" && event.shiftKey);
    if (!undo && !redo) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest(".find-widget, .monaco-findInput")) return;
    event.preventDefault();
    event.stopPropagation();
    codeEditor.trigger("keyboard", redo ? "redo" : "undo", null);
  };
  node.addEventListener("keydown", onKeyDown, true);
  return () => node.removeEventListener("keydown", onKeyDown, true);
}

export function insertSnippet(codeEditor: editor.IStandaloneCodeEditor, snippet: string) {
  codeEditor.focus();
  const controller = codeEditor.getContribution("snippetController2") as { insert?: (template: string) => void } | null;
  if (controller?.insert) {
    controller.insert(snippet);
    return;
  }
  const selection = codeEditor.getSelection();
  if (!selection) return;
  const plain = snippet.replace(/\$\{\d+:([^}]*)\}/g, "$1").replace(/\$\d+/g, "");
  codeEditor.executeEdits("snippet", [{ range: selection, text: plain, forceMoveMarkers: true }]);
}

export function registerSqlEditor(monaco: Monaco) {
  if (registered) return;
  registered = true;

  monaco.languages.registerHoverProvider("sql", {
    provideHover(model: editor.ITextModel, position: Position) {
      const word = model.getWordAtPosition(position);
      if (!word) return;
      const refs = editorReferences(model.getValue(), model.getOffsetAt(position), catalog);
      const prefix = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
      const alias = prefix.match(/([\w$]+)[\]"\x60]?\s*\.\s*[\["\x60]?$/)?.[1]?.toLowerCase();
      const columns = catalog.columns.filter(c => c.name.toLowerCase() === word.word.toLowerCase() &&
        refs.some(r => (!alias || (r.alias || r.name).toLowerCase() === alias) &&
          (!r.database || r.database === catalog.database) && r.name === c.table && r.schema === c.schema));
      if (!columns.length) return;
      return { contents: columns.map(c => ({ value: [c.schema,c.table,c.name].join(".") + " · " + c.dataType +
        (c.nullable == null ? " · nullability unknown" : c.nullable ? " · NULL" : " · NOT NULL") })) };
    },
  });
  monaco.languages.registerSignatureHelpProvider("sql", {
    signatureHelpTriggerCharacters: ["(", ",", " "],
    async provideSignatureHelp(model: editor.ITextModel, position: Position, token: CancellationToken, context: languages.SignatureHelpContext) {
      const snapshot = catalog;
      const version = model.getVersionId();
      const call = callAt(model.getValue(), model.getOffsetAt(position), snapshot);
      if (!call) return;
      const connection = snapshot.connectionId;
      if (snapshot.engine === "mssql" && connection && call.candidates.length === 1) {
        const routine = call.candidates[0];
        const cache = defaultsByCatalog.get(snapshot) ?? new Map<string, Promise<Map<string, string>>>();
        defaultsByCatalog.set(snapshot, cache);
        if (!cache.has(routine.specific)) {
          cache.set(routine.specific, scriptRoutine(connection, snapshot.database, routine.schema, routine.name, "procedure")
            .then(parameterDefaults).catch(() => new Map<string, string>()));
        }
        const defaults = await cache.get(routine.specific)!;
        if (token.isCancellationRequested || snapshot !== catalog || model.isDisposed() || model.getVersionId() !== version) return;
        for (const p of routine.parameters) {
          const value = defaults.get(p.label.split(" ")[0].toLowerCase());
          if (value && !p.label.includes(" = ")) p.label += " = " + value;
        }
      }
      return { dispose() {}, value: {
        activeSignature: Math.min(context.activeSignatureHelp?.activeSignature ?? 0, call.candidates.length - 1),
        activeParameter: call.index,
        signatures: call.candidates.map(c => ({
          label: c.schema + "." + c.name + "(" + c.parameters.map(p => p.label).join(", ") + ")",
          parameters: c.parameters,
        })),
      } };
    },
  });

  monaco.languages.registerCompletionItemProvider("sql", {
    triggerCharacters: [".", " ", "("],
    async provideCompletionItems(model: editor.ITextModel, position: Position, _context: languages.CompletionContext, token: CancellationToken) {
      const engine = engines.get(model) ?? catalog.engine;
      const snapshot = catalog;
      const version = model.getVersionId();
      const sql = model.getValue();
      const offset = model.getOffsetAt(position);
      const loader = loadDatabase;
      if (loader) {
        const requests = pending;
        await Promise.all(completionDatabases(sql, offset, snapshot).map((database) => {
          if (snapshot.catalogs?.[database]) return Promise.resolve();
          let request = requests.get(database);
          if (!request) {
            request = loader(database).then((loaded) => {
              if (catalog === snapshot) (snapshot.catalogs ??= {})[database] = loaded;
            }).catch(() => undefined).finally(() => requests.delete(database));
            requests.set(database, request);
          }
          return request;
        }));
      }
      if (token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version || catalog !== snapshot) {
        return { suggestions: [] };
      }
      const word = model.getWordUntilPosition(position);
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };
      const suggestions = buildSqlSuggestions({
        sql,
        offset,
        catalog: { ...snapshot, engine },
        snippets: [...SQL_SNIPPETS, ...readTemplates().filter(item => item.engine === engine)],
        functions: sqlFunctions(engine),
      }).map((suggestion) => toCompletion(monaco, range, suggestion));
      return { suggestions };
    },
  });

  monaco.languages.registerDocumentFormattingEditProvider("sql", {
    provideDocumentFormattingEdits(model: editor.ITextModel) {
      try {
        const text = formatSql(model.getValue(), engines.get(model) ?? catalog.engine);
        return [{ range: model.getFullModelRange(), text }];
      } catch {
        return [];
      }
    },
  });
}

function toCompletion(
  monaco: Monaco,
  range: { startLineNumber: number; endLineNumber: number; startColumn: number; endColumn: number },
  suggestion: SqlSuggestion,
) {
  const kinds = monaco.languages.CompletionItemKind;
  const kind = {
    snippet: kinds.Snippet,
    function: kinds.Function,
    database: kinds.Class,
    schema: kinds.Module,
    table: kinds.Struct,
    view: kinds.Interface,
    column: kinds.Field,
    routine: kinds.Method,
    keyword: kinds.Keyword,
  }[suggestion.kind];
  return {
    label: suggestion.label,
    kind,
    insertText: suggestion.insertText,
    insertTextRules: suggestion.snippet ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
    detail: suggestion.detail,
    documentation: suggestion.documentation,
    range,
    sortText: suggestion.sort,
    filterText: suggestion.filterText,
  };
}

export function defineSqlThemes(monaco: Monaco) {
  monaco.editor.defineTheme("ssms", {
    base: "vs",
    inherit: true,
    rules: [
      { token: "keyword", foreground: "0000FF" },
      { token: "string", foreground: "A31515" },
      { token: "comment", foreground: "008000" },
      { token: "number", foreground: "098658" },
    ],
    colors: {
      "editor.background": "#FFFFFF",
      "editor.foreground": "#000000",
      "editorLineNumber.foreground": "#2B91AF",
      "editor.selectionBackground": "#ADD6FF",
      "editorCursor.foreground": "#000000",
    },
  });
  monaco.editor.defineTheme("ssms-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [
      { token: "keyword", foreground: "569CD6" },
      { token: "string", foreground: "CE9178" },
      { token: "comment", foreground: "6A9955" },
      { token: "number", foreground: "B5CEA8" },
    ],
    colors: {
      "editor.background": "#1E1E1E",
      "editor.foreground": "#D4D4D4",
      "editorLineNumber.foreground": "#858585",
      "editor.selectionBackground": "#264F78",
      "editorCursor.foreground": "#AEAFAD",
    },
  });
}
