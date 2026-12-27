export type EngineKind = "mssql" | "postgres" | "mysql";

export const environments = ["Unspecified", "Development", "Test", "Staging", "Production"] as const;
export type Environment = typeof environments[number];
export type Profile = {
  folder?: string;
  pinnedAt?: number | null;
  favorite?: boolean;
  environment?: Environment;
  readOnly?: boolean;
  id: string;
  name: string;
  engine: EngineKind;
  host: string;
  port: number;
  username: string;
  windowsAuth?: boolean;
  database: string;
  trustCert: boolean;
  encrypt: boolean;
  ssl: boolean;
  rememberPassword: boolean;
  lastConnectedAt?: string | null;
};

export type ConnectPayload = {
  readOnly?: boolean;
  savedProfileId?: string;
  engine: EngineKind;
  name: string;
  host: string;
  port: number;
  username: string;
  password: string;
  windowsAuth?: boolean;
  database: string;
  trustCert: boolean;
  encrypt: boolean;
  ssl: boolean;
};

export type Connection = {
  profileId?: string;
  environment?: Environment;
  readOnly?: boolean;
  offline?: boolean;
  connectionError?: string;
  id: string;
  name: string;
  engine: EngineKind;
  host: string;
  port: number;
  username: string;
  database: string;
  databases: string[];
};

export type DbObject = {
  fetchedAt?: string;
  schema: string;
  name: string;
  kind: "table" | "view" | "procedure" | "function" | string;
  created?: string;
  rowCount?: number | null;
  sizeBytes?: number | null;
  modified?: string | null;
};

export type ColumnRef = {
  schema: string;
  table: string;
  name: string;
  dataType: string;
};

export type ColumnInfo = {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
};

export type ResultSet = {
  columns: string[];
  rows: Array<Array<string | null>>;
  rowsAffected: number;
  truncated: boolean;
};

export type QueryMessage = {
  level: "info" | "warn" | "error" | string;
  text: string;
};

export type QueryResponse = {
  resultSets: ResultSet[];
  messages: QueryMessage[];
  elapsedMs: number;
};

export type ScriptResult = {
  sql: string;
  warnings: string[];
};

export type HistoryQuery = {
  account: string | null;
  favorite: boolean;
  fetched: number | null;
  affected: number | null;
  id: number;
  createdAt: string;
  engine: string;
  server: string;
  databaseName: string;
  sql: string;
  status: string;
  error: string;
  elapsedMs: number;
  rowCount: number;
  backupRows: number;
  rollbackCount: number;
};

export type HistoryBackup = {
  statementIndex: number;
  kind: string;
  tableName: string;
  rowCount: number;
  rolledBack: boolean;
  columns: string[];
  rows: Array<Array<string | null>>;
};

export type HistoryDetail = HistoryQuery & {
  messages: QueryMessage[];
  resultSets: ResultSet[];
  backups: HistoryBackup[];
};

export type AppEvent = {
  id: number;
  createdAt: string;
  level: string;
  kind: string;
  message: string;
};

export type AppSettings = {
  historyDays: number;
  aiProvider: "api" | "codex";
  aiBaseUrl: string;
  aiModel: string;
  aiApiKey: string;
};

export type AskReply = {
  sql: string;
  note: string;
};

export type QueryTab = {
  transaction?: { id: string; started: number };
  changingTransaction?: boolean;
  cancelling?: boolean;
  operationId?: string;
  resultTarget?: string;
  resultEngine?: EngineKind;
  fullResults?: ResultSet[];
  savedSql: string | null;
  filePath?: string;
  previousTarget?: string;
  pinned?: boolean;
  id: string;
  title: string;
  sql: string;
  connectionId: string | null;
  database: string;
  resultSets: ResultSet[];
  messages: QueryMessage[];
  elapsedMs: number | null;
  running: boolean;
  runStartedAt: number | null;
  activePane: "results" | "messages";
  line: number;
  column: number;
};

export function engineLabel(engine: EngineKind): string {
  if (engine === "mssql") return "SQL Server";
  if (engine === "postgres") return "PostgreSQL";
  return "MySQL";
}

export function defaultPort(engine: EngineKind): number {
  if (engine === "mssql") return 1433;
  if (engine === "postgres") return 5432;
  return 3306;
}

export function quoteIdent(engine: EngineKind, name: string): string {
  if (engine === "mssql") return `[${name.split("]").join("]]")}]`;
  if (engine === "postgres") return `"${name.split('"').join('""')}"`;
  return `\`${name.split("`").join("``")}\``;
}

export function objectTabTitle(engine: EngineKind, schema: string, name: string): string {
  const schemaName = schema.trim();
  const objectName = name.trim();
  if (engine === "mysql" || schemaName === "") return objectName;
  return `${schemaName}.${objectName}`;
}

export function defaultSchema(engine: EngineKind, database: string): string {
  if (engine === "mssql") return "dbo";
  if (engine === "postgres") return "public";
  return database;
}

export function selectTopSql(engine: EngineKind, schema: string, table: string): string {
  if (engine === "mssql") {
    return `SELECT TOP (1000) *\nFROM ${quoteIdent(engine, schema)}.${quoteIdent(engine, table)};`;
  }
  if (engine === "postgres") {
    return `SELECT *\nFROM ${quoteIdent(engine, schema)}.${quoteIdent(engine, table)}\nLIMIT 1000;`;
  }
  return `SELECT *\nFROM ${quoteIdent(engine, table)}\nLIMIT 1000;`;
}

export function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

export function dropObjectSql(engine: EngineKind, database: string, object: DbObject): string {
  const { kind, name, schema } = object;
  if (kind !== "table" && kind !== "procedure") throw new Error("Unsupported object type.");
  const namespace = engine === "mysql" ? database : schema;
  if ([database, namespace, name].some(value => !value || value !== value.trim() || /[\r\n\0]/.test(value))) {
    throw new Error("Invalid database, schema or object name.");
  }
  const qualified = [namespace, name].map(part => quoteIdent(engine, part)).join(".");
  return `DROP ${kind === "table" ? "TABLE" : "PROCEDURE"} ${qualified};`;
}
