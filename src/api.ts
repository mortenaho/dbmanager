import { invoke } from "./loading";
import type {
  ColumnInfo,
  ColumnRef,
  ConnectPayload,
  Connection,
  DbObject,
  Profile,
  QueryResponse,
  ScriptResult,
  HistoryQuery,
  HistoryDetail,
  AppEvent,
  AppSettings,
  AskReply,
} from "./types";

export function testConnection(payload: ConnectPayload): Promise<void> {
  return invoke("test_connection", { payload });
}

export function connectServer(payload: ConnectPayload): Promise<Connection> {
  return invoke<Connection>("connect", { payload });
}

export function disconnectServer(connectionId: string): Promise<void> {
  return invoke("disconnect", { connectionId });
}

export function listDatabases(connectionId: string, reconnect = false): Promise<string[]> {
  return invoke<string[]>("list_databases", { connectionId, reconnect });
}

export function listObjects(connectionId: string, database: string): Promise<DbObject[]> {
  return invoke<DbObject[]>("list_objects", { connectionId, database });
}

export function listColumns(
  connectionId: string,
  database: string,
  schema: string,
  table: string,
): Promise<ColumnInfo[]> {
  return invoke<ColumnInfo[]>("list_columns", { connectionId, database, schema, table });
}

export function listAllColumns(connectionId: string, database: string): Promise<ColumnRef[]> {
  return invoke<ColumnRef[]>("list_all_columns", { connectionId, database });
}

export function createDatabase(connectionId: string, name: string, collation?: string): Promise<string[]> {
  return invoke<string[]>("create_database", { connectionId, name, collation: collation || null });
}

export function renameObject(
  connectionId: string,
  kind: "database" | "table" | "procedure",
  database: string,
  schema: string,
  name: string,
  newName: string,
): Promise<string> {
  return invoke<string>("rename_object", { connectionId, kind, database, schema, name, newName });
}

export type ScriptGenerateRequest = {
  includeCreate: boolean;
  includeData: boolean;
  includeDatabase?: boolean;
  includeSchemas?: boolean;
  includeDependencies?: boolean;
  includeForeignKeys?: boolean;
  dropMode?: string;
  extras?: string[];
  includeTables?: boolean;
  includeViews?: boolean;
  includeProcedures?: boolean;
  includeFunctions?: boolean;
  selected?: Array<{ schema: string; name: string; kind: string }> | null;
};

export function generateScript(
  connectionId: string,
  database: string,
  schema: string,
  name: string,
  kind: string,
  includeCreate: boolean,
  includeData: boolean,
  options: ScriptGenerateRequest = {
    includeCreate,
    includeData,
  },
): Promise<ScriptResult> {
  return invoke<ScriptResult>("generate_script", {
    connectionId,
    database,
    schema,
    name,
    kind,
    includeCreate: options.includeCreate,
    includeData: options.includeData,
    includeDatabase: options.includeDatabase,
    includeSchemas: options.includeSchemas,
    includeDependencies: options.includeDependencies,
    includeForeignKeys: options.includeForeignKeys,
    dropMode: options.dropMode,
    extras: options.extras,
    includeTables: options.includeTables,
    includeViews: options.includeViews,
    includeProcedures: options.includeProcedures,
    includeFunctions: options.includeFunctions,
    selected: options.selected ?? null,
  });
}

export function scriptRoutine(
  connectionId: string,
  database: string,
  schema: string,
  name: string,
  kind: string,
  specific?: string,
): Promise<string> {
  return invoke<string>("script_routine", { connectionId, database, schema, name, kind, specific });
}

export function executeSql(
  connectionId: string,
  database: string,
  sql: string,
  maxRows = 5000,
  updateRoutines = false,
  transactionId?: string,
  operationId?: string,
): Promise<QueryResponse> {
  return invoke<QueryResponse>("execute_sql", { connectionId, database, sql, maxRows, updateRoutines, transactionId, operationId });
}

export function cancelSql(connectionId: string, operationId?: string): Promise<void> {
  return invoke("cancel_sql", { connectionId, operationId });
}

export function parseSql(
  connectionId: string,
  database: string,
  sql: string,
  operationId?: string,
): Promise<QueryResponse> {
  return invoke<QueryResponse>("parse_sql", { connectionId, database, sql, operationId });
}

export function loadProfiles(): Promise<Profile[]> {
  return invoke<Profile[]>("load_profiles");
}

export function saveProfile(connectionId: string, profile: Profile): Promise<Profile> {
  return invoke<Profile>("save_profile", { connectionId, profile });
}

export function organizeProfiles(profiles: Profile[]): Promise<Profile[]> {
  const changes = profiles.map(({ id, folder = "", favorite = false, pinnedAt = null }) =>
    ({ id, folder, favorite, pinnedAt }));
  return invoke("organize_profiles", { changes });
}

export function deleteProfile(id: string): Promise<void> {
  return invoke("delete_profile", { id });
}

export function listHistory(needle = "", filters = {}): Promise<HistoryQuery[]> {
  return invoke<HistoryQuery[]>("list_history", { needle, filters, limit: 500 });
}

export function getHistory(id: number): Promise<HistoryDetail> {
  return invoke<HistoryDetail>("get_history", { id });
}

export function rollbackHistory(connectionId: string, id: number, reviewed?: QueryResponse["resultSets"]): Promise<QueryResponse> {
  return invoke<QueryResponse>("rollback_history", { connectionId, id, reviewed });
}

export async function confirmHistoryDeletion(id?: number): Promise<boolean> {
  const counts = await invoke<number[]>("history_deletion_counts", { id });
  const [queries, results, backups, logs] = counts;
  const scope = id == null ? "all history across all connections, including filtered-out entries" : `history entry #${id}`;
  if (!window.confirm(
    `Permanently delete ${scope}?\n\nQueries: ${queries}\nResult sets: ${results}\nRow backups: ${backups}\nLogs: ${logs}`,
  )) return false;
  await invoke(id == null ? "clear_history" : "delete_history", { id, expected: counts });
  return true;
}

export function listEvents(needle = ""): Promise<AppEvent[]> {
  return invoke<AppEvent[]>("list_events", { needle, limit: 200 });
}

export function logEvent(level: string, kind: string, message: string): Promise<void> {
  return invoke("log_event", { level, kind, message });
}

export function loadSettings(): Promise<AppSettings> {
  return invoke<AppSettings>("load_settings");
}

export function saveSettings(settings: AppSettings): Promise<AppSettings> {
  return invoke<AppSettings>("save_settings", {
    historyDays: settings.historyDays,
    aiProvider: settings.aiProvider,
    aiBaseUrl: settings.aiBaseUrl,
    aiModel: settings.aiModel,
    aiApiKey: settings.aiApiKey,
  });
}

export function askSql(engine: string, database: string, schema: string, question: string, review: { provider: string; baseUrl: string; model: string }): Promise<AskReply> {
  return invoke<AskReply>("ask_sql", { engine, database, schema, question, ...review });
}

export function fullBackup(connectionId: string, database: string, path: string): Promise<void> {
  return invoke("full_backup", { connectionId, database, path });
}
