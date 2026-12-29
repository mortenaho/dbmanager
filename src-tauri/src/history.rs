use std::path::Path;
use std::sync::Mutex;

use chrono::{Duration, SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use tauri::{AppHandle, Manager};

use crate::model::{EngineKind, QueryMessage, ResultSet};

const MAX_CACHED_ROWS: usize = 2_000;

pub struct HistoryDb(pub Mutex<Connection>);

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub history_days: u32,
    pub ai_provider: String,
    pub ai_base_url: String,
    pub ai_model: String,
    pub ai_api_key: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    pub id: i64,
    pub created_at: String,
    pub engine: String,
    pub server: String,
    pub account: Option<String>,
    pub favorite: bool,
    pub affected: Option<i64>,
    pub fetched: Option<i64>,
    pub database_name: String,
    pub sql: String,
    pub status: String,
    pub error: String,
    pub elapsed_ms: i64,
    pub row_count: i64,
    pub backup_rows: i64,
    pub rollback_count: i64,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryDetail {
    #[serde(flatten)]
    pub query: HistoryQuery,
    pub messages: Vec<QueryMessage>,
    pub result_sets: Vec<ResultSet>,
    pub backups: Vec<BackupInfo>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub statement_index: i64,
    pub kind: String,
    pub table_name: String,
    pub row_count: i64,
    pub rolled_back: bool,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
}

#[derive(Debug, Clone)]
pub struct NewBackup {
    pub statement_index: i64,
    pub kind: String,
    pub table_name: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    pub key_columns: Vec<String>,
    pub write_columns: Vec<String>,
    pub identity_insert: bool,
    pub overriding_system: bool,
}

#[derive(Debug, Clone)]
pub struct LoadedBackup {
    pub kind: String,
    pub table_name: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    pub key_columns: Vec<String>,
    pub write_columns: Vec<String>,
    pub identity_insert: bool,
    pub overriding_system: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEvent {
    pub id: i64,
    pub created_at: String,
    pub level: String,
    pub kind: String,
    pub message: String,
}

pub struct QueryRecord<'a> {
    pub engine: EngineKind,
    pub server: &'a str,
    pub account: &'a str,
    pub database: &'a str,
    pub sql: &'a str,
    pub elapsed_ms: u128,
    pub status: &'a str,
    pub error: &'a str,
    pub messages: &'a [QueryMessage],
    pub sets: &'a [ResultSet],
}

impl HistoryDb {
    pub fn with_conn<T>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        let conn = self.0.lock().map_err(|e| e.to_string())?;
        f(&conn)
    }

    pub fn note(&self, level: &str, kind: &str, message: &str) {
        if let Err(error) = self.with_conn(|conn| log_event(conn, level, kind, message)) {
            eprintln!("history: {error}");
        }
    }

    pub fn remember_with(&self, record: QueryRecord<'_>, backups: &[NewBackup]) -> Option<i64> {
        self.with_conn(|conn| record_query(conn, record, backups))
            .map_err(|error| eprintln!("history: {error}")).ok()
    }
}

pub fn open_app(app: &AppHandle) -> Result<HistoryDb, Box<dyn std::error::Error>> {
    let dir = app.path().app_config_dir()?;
    let conn = open_file(&dir.join("history.db"))
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::Other, message))?;
    Ok(HistoryDb(Mutex::new(conn)))
}

pub fn open_file(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    migrate(&conn)?;
    let days = load_settings(&conn)?.history_days;
    purge(&conn, days)?;
    Ok(conn)
}

fn migrate(conn: &Connection) -> Result<(), String> {
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|e| e.to_string())?;
    conn.pragma_update(None, "journal_mode", "WAL")
        .map_err(|e| e.to_string())?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
         );
         INSERT INTO settings(key, value) VALUES ('history_days', '30')
            ON CONFLICT(key) DO NOTHING;
         CREATE TABLE IF NOT EXISTS events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT NOT NULL,
            level TEXT NOT NULL,
            kind TEXT NOT NULL,
            message TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS events_created ON events(created_at DESC);
         CREATE TABLE IF NOT EXISTS queries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT NOT NULL,
            engine TEXT NOT NULL,
            server TEXT NOT NULL,
            database_name TEXT NOT NULL,
            sql TEXT NOT NULL,
            status TEXT NOT NULL,
            error TEXT NOT NULL,
            elapsed_ms INTEGER NOT NULL,
            row_count INTEGER NOT NULL,
            messages_json TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS queries_created ON queries(created_at DESC);
         CREATE TABLE IF NOT EXISTS query_sets (
            query_id INTEGER NOT NULL,
            set_index INTEGER NOT NULL,
            columns_json TEXT NOT NULL,
            rows_json TEXT NOT NULL,
            rows_affected INTEGER NOT NULL,
            truncated INTEGER NOT NULL,
            PRIMARY KEY (query_id, set_index),
            FOREIGN KEY (query_id) REFERENCES queries(id) ON DELETE CASCADE
         );
         CREATE TABLE IF NOT EXISTS snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            query_id INTEGER NOT NULL,
            statement_index INTEGER NOT NULL,
            kind TEXT NOT NULL,
            table_name TEXT NOT NULL,
            columns_json TEXT NOT NULL,
            rows_json TEXT NOT NULL,
            key_columns_json TEXT NOT NULL,
            write_columns_json TEXT NOT NULL,
            identity_insert INTEGER NOT NULL,
            overriding_system INTEGER NOT NULL,
            row_count INTEGER NOT NULL,
            rolled_back INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY (query_id) REFERENCES queries(id) ON DELETE CASCADE
         );
         CREATE INDEX IF NOT EXISTS snapshots_query ON snapshots(query_id);",
    )
    .map_err(|e| e.to_string())?;
    for (name, ty) in [
        ("account", "TEXT"),
        ("favorite", "INTEGER NOT NULL DEFAULT 0"),
        ("affected", "INTEGER"),
        ("fetched", "INTEGER"),
    ] {
        if !conn.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('queries') WHERE name=?1)", [name], |r| r.get::<_, bool>(0)).map_err(|e| e.to_string())? {
            conn.execute_batch(&format!("ALTER TABLE queries ADD COLUMN {name} {ty}"))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn result_policy(conn: &Connection, engine: &str, server: &str, account: &str, enabled: Option<bool>) -> Result<bool, String> {
    let key = format!("results:{engine}:{}:{server}:{account}", server.len());
    if let Some(value) = enabled {
        put_setting(conn, &key, if value { "on" } else { "off" })?;
    }
    Ok(setting_text(conn, &key)? != "off")
}

fn setting_text(conn: &Connection, key: &str) -> Result<String, String> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(value.unwrap_or_default())
}

fn put_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn load_settings(conn: &Connection) -> Result<AppSettings, String> {
    let days = setting_text(conn, "history_days")?
        .parse()
        .ok()
        .unwrap_or(30);
    Ok(AppSettings {
        history_days: normalize_days(days),
        ai_provider: match setting_text(conn, "ai_provider")?.as_str() {
            "codex" => "codex".into(),
            _ => "api".into(),
        },
        ai_base_url: setting_text(conn, "ai_base_url")?,
        ai_model: setting_text(conn, "ai_model")?,
        ai_api_key: setting_text(conn, "ai_api_key")?,
    })
}

pub fn save_settings(conn: &Connection, days: u32) -> Result<AppSettings, String> {
    let days = normalize_days(days);
    if load_settings(conn)?.history_days != days {
        put_setting(conn, "history_days", &days.to_string())?;
        purge(conn, days)?;
    }
    load_settings(conn)
}

pub fn save_assistant(
    conn: &Connection,
    base_url: &str,
    model: &str,
    api_key: &str,
) -> Result<AppSettings, String> {
    put_setting(conn, "ai_base_url", base_url.trim())?;
    put_setting(conn, "ai_model", model.trim())?;
    put_setting(conn, "ai_api_key", api_key.trim())?;
    load_settings(conn)
}

pub fn save_assistant_provider(conn: &Connection, provider: &str) -> Result<(), String> {
    if !matches!(provider, "api" | "codex") {
        return Err("Unknown assistant provider.".into());
    }
    put_setting(conn, "ai_provider", provider)
}

pub fn normalize_days(days: u32) -> u32 {
    match days {
        0 | 1 | 7 | 30 | 90 | 365 => days,
        _ => 30,
    }
}

pub fn purge(conn: &Connection, days: u32) -> Result<(), String> {
    if days == 0 {
        return Ok(());
    }
    let cutoff =
        (Utc::now() - Duration::days(days as i64)).to_rfc3339_opts(SecondsFormat::Millis, true);
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "DELETE FROM snapshots WHERE query_id IN (SELECT id FROM queries WHERE created_at < ?1)",
        params![cutoff],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM queries WHERE created_at < ?1", params![cutoff])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM events WHERE created_at < ?1", params![cutoff])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub fn log_event(conn: &Connection, level: &str, kind: &str, message: &str) -> Result<(), String> {
    let level = match level {
        "error" | "warn" => level,
        _ => "info",
    };
    let kind = kind.trim();
    let kind = if kind.is_empty() { "app" } else { kind };
    conn.execute(
        "INSERT INTO events(created_at, level, kind, message) VALUES (?1, ?2, ?3, ?4)",
        params![now(), level, kind, message.trim()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn list_events(conn: &Connection, needle: &str, limit: i64) -> Result<Vec<AppEvent>, String> {
    let limit = limit.clamp(1, 500);
    let needle = needle.trim();
    let sql = if needle.is_empty() {
        "SELECT id, created_at, level, kind, message FROM events ORDER BY id DESC LIMIT ?1"
    } else {
        "SELECT id, created_at, level, kind, message FROM events
         WHERE message LIKE ?1 ESCAPE '\\' OR kind LIKE ?1 ESCAPE '\\'
         ORDER BY id DESC LIMIT ?2"
    };
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let mut rows = if needle.is_empty() {
        stmt.query(params![limit]).map_err(|e| e.to_string())?
    } else {
        stmt.query(params![like(needle), limit])
            .map_err(|e| e.to_string())?
    };
    let mut items = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        items.push(AppEvent {
            id: row.get(0).map_err(|e| e.to_string())?,
            created_at: row.get(1).map_err(|e| e.to_string())?,
            level: row.get(2).map_err(|e| e.to_string())?,
            kind: row.get(3).map_err(|e| e.to_string())?,
            message: row.get(4).map_err(|e| e.to_string())?,
        });
    }
    Ok(items)
}

pub fn insert_backups(tx: &Connection, id: i64, backups: &[NewBackup]) -> Result<(), String> {
    for backup in backups {
        let columns_json = serde_json::to_string(&backup.columns).map_err(|e| e.to_string())?;
        let rows_json = serde_json::to_string(&backup.rows).map_err(|e| e.to_string())?;
        let key_columns_json =
            serde_json::to_string(&backup.key_columns).map_err(|e| e.to_string())?;
        let write_columns_json =
            serde_json::to_string(&backup.write_columns).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO snapshots(
                query_id, statement_index, kind, table_name, columns_json, rows_json,
                key_columns_json, write_columns_json, identity_insert, overriding_system, row_count, rolled_back
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 0)",
            params![
                id,
                backup.statement_index,
                backup.kind,
                backup.table_name,
                columns_json,
                rows_json,
                key_columns_json,
                write_columns_json,
                if backup.identity_insert { 1 } else { 0 },
                if backup.overriding_system { 1 } else { 0 },
                backup.rows.len() as i64
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn masking_columns(conn: &Connection, names: Option<Vec<String>>) -> Result<Vec<String>, String> {
    if let Some(names) = names {
        if names.iter().any(|name| name.trim().is_empty()) {
            return Err("A masking column name cannot be empty.".into());
        }
        let value = serde_json::to_string(&names).map_err(|e| e.to_string())?;
        put_setting(conn, "masking_columns", &value)?;
        return Ok(names);
    }
    let raw = setting_text(conn, "masking_columns")?;
    if raw.is_empty() { return Ok(Vec::new()); }
    serde_json::from_str(&raw).map_err(|_| "Cannot read masking settings.".into())
}

pub fn record_query(
    conn: &Connection,
    record: QueryRecord<'_>,
    backups: &[NewBackup],
) -> Result<i64, String> {
    let masking = !masking_columns(conn, None)?.is_empty();
    let cache = !masking && result_policy(conn, engine_label(record.engine), record.server, record.account, None)?;
    let (sets, notes) = cache_sets(if cache { record.sets } else { &[] });
    let affected = record.sets.iter().filter(|s| s.columns.is_empty())
        .map(|s| s.rows_affected as i64).reduce(|a, b| a.saturating_add(b));
    let fetched = record.sets.iter().filter(|s| !s.columns.is_empty())
        .map(|s| s.rows_affected.max(s.rows.len() as u64) as i64).reduce(|a, b| a.saturating_add(b));
    let mut messages = if masking { Vec::new() } else { record.messages.to_vec() };
    for note in notes {
        messages.push(QueryMessage::info(note));
    }
    let messages_json = serde_json::to_string(&messages).map_err(|e| e.to_string())?;
    let row_count: i64 = record.sets.iter().map(|set| set.rows.len() as i64).sum();
    let elapsed = i64::try_from(record.elapsed_ms).unwrap_or(i64::MAX);
    let stored_sql = if masking { "-- Hidden by Data Masking" } else { record.sql };
    let preview = sql_preview(stored_sql);
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO queries(created_at, engine, server, database_name, sql, status, error, elapsed_ms, row_count, messages_json, account, affected, fetched)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            now(),
            engine_label(record.engine),
            record.server,
            record.database,
            stored_sql,
            record.status,
            if masking { "" } else { record.error },
            elapsed,
            row_count,
            messages_json, record.account, affected, fetched
        ],
    )
    .map_err(|e| e.to_string())?;
    let id = tx.last_insert_rowid();
    for (index, set) in sets.iter().enumerate() {
        tx.execute(
            "INSERT INTO query_sets(query_id, set_index, columns_json, rows_json, rows_affected, truncated)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                id,
                index as i64,
                set.columns_json,
                set.rows_json,
                set.rows_affected as i64,
                if set.truncated { 1 } else { 0 }
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    insert_backups(&tx, id, backups)?;
    let level = if record.status == "error" {
        "error"
    } else {
        "info"
    };
    tx.execute(
        "INSERT INTO events(created_at, level, kind, message) VALUES (?1, ?2, 'query', ?3)",
        params![
            now(),
            level,
            format!(
                "{} {} — {} ({} rows, {} ms)",
                if record.status == "error" {
                    "Failed"
                } else {
                    "Ran"
                },
                record.database,
                preview,
                row_count,
                elapsed
            )
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(id)
}

#[derive(Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HistoryFilter {
    pub connection: String,
    pub database: String,
    pub status: String,
    pub from: String,
    pub until: String,
    pub sort: String,
    pub favorites: bool,
    pub offset: u32,
}

#[cfg(test)]
fn list_queries(conn: &Connection, needle: &str, limit: i64) -> Result<Vec<HistoryQuery>, String> {
    search_queries(conn, needle, limit, HistoryFilter::default())
}

pub fn search_queries(conn: &Connection, needle: &str, limit: i64, f: HistoryFilter) -> Result<Vec<HistoryQuery>, String> {
    let mut stmt = conn.prepare(
        "SELECT id, created_at, engine, server, database_name, sql, status, error, elapsed_ms, row_count,
                COALESCE((SELECT SUM(row_count) FROM snapshots s WHERE s.query_id = queries.id), 0),
                (SELECT COUNT(*) FROM snapshots s WHERE s.query_id = queries.id AND s.rolled_back = 0),
                account, favorite, affected, fetched
         FROM queries
         WHERE (sql LIKE ?1 ESCAPE '\\' OR database_name LIKE ?1 ESCAPE '\\'
            OR server LIKE ?1 ESCAPE '\\' OR error LIKE ?1 ESCAPE '\\')
           AND instr(lower(engine || ' ' || coalesce(account,'') || '@' || server), lower(?2)) > 0
           AND (?3='' OR database_name=?3)
           AND (?4='' OR status=?4 OR (?4='failed' AND status!='ok'))
           AND created_at>=?5 AND (?6='' OR created_at<?6)
           AND (?7=0 OR favorite=1)
         ORDER BY CASE WHEN ?8='slow' THEN elapsed_ms END DESC,
                  CASE WHEN ?8='fast' THEN elapsed_ms END ASC, id DESC LIMIT ?9 OFFSET ?10"
    ).map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![like(needle.trim()), f.connection.trim(), f.database.trim(),
        f.status, f.from, f.until, f.favorites, f.sort, limit.clamp(1, 500), f.offset]).map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        items.push(map_query(row).map_err(|e| e.to_string())?);
    }
    Ok(items)
}

pub fn get_query(conn: &Connection, id: i64) -> Result<HistoryDetail, String> {
    let query = conn
        .query_row(
            "SELECT id, created_at, engine, server, database_name, sql, status, error, elapsed_ms, row_count,
                    COALESCE((SELECT SUM(row_count) FROM snapshots s WHERE s.query_id = queries.id), 0),
                    COALESCE((SELECT COUNT(*) FROM snapshots s WHERE s.query_id = queries.id AND s.rolled_back = 0), 0),
                    account, favorite, affected, fetched, messages_json
             FROM queries WHERE id = ?1",
            params![id],
            |row| {
                let messages_json: String = row.get(16)?;
                Ok((map_query(row)?, messages_json))
            },
        )
        .map_err(|_| "This history entry was not found.".to_string())?;
    let messages = serde_json::from_str(&query.1).unwrap_or_default();
    let mut stmt = conn
        .prepare(
            "SELECT columns_json, rows_json, rows_affected, truncated
             FROM query_sets WHERE query_id = ?1 ORDER BY set_index",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![id]).map_err(|e| e.to_string())?;
    let mut result_sets = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let columns: Vec<String> =
            serde_json::from_str(&row.get::<_, String>(0).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        let values: Vec<Vec<Option<String>>> =
            serde_json::from_str(&row.get::<_, String>(1).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        let affected: i64 = row.get(2).map_err(|e| e.to_string())?;
        let truncated: i64 = row.get(3).map_err(|e| e.to_string())?;
        result_sets.push(ResultSet {
            columns,
            rows: values,
            rows_affected: affected.max(0) as u64,
            truncated: truncated != 0,
        });
    }
    Ok(HistoryDetail {
        query: query.0,
        messages,
        result_sets,
        backups: backup_info(conn, id)?,
    })
}

pub fn backup_info(conn: &Connection, id: i64) -> Result<Vec<BackupInfo>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT statement_index, kind, table_name, row_count, rolled_back,
                    columns_json, rows_json
             FROM snapshots WHERE query_id = ?1 ORDER BY statement_index",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![id]).map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let rolled: i64 = row.get(4).map_err(|e| e.to_string())?;
        let columns: Vec<String> = serde_json::from_str(
            &row.get::<_, String>(5).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        let rows: Vec<Vec<Option<String>>> = serde_json::from_str(
            &row.get::<_, String>(6).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        items.push(BackupInfo {
            statement_index: row.get(0).map_err(|e| e.to_string())?,
            kind: row.get(1).map_err(|e| e.to_string())?,
            table_name: row.get(2).map_err(|e| e.to_string())?,
            row_count: row.get(3).map_err(|e| e.to_string())?,
            rolled_back: rolled != 0,
            columns,
            rows,
        });
    }
    Ok(items)
}

pub fn load_pending_backups(conn: &Connection, id: i64) -> Result<Vec<LoadedBackup>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT kind, table_name, columns_json, rows_json, key_columns_json, write_columns_json,
                    identity_insert, overriding_system
             FROM snapshots
             WHERE query_id = ?1 AND rolled_back = 0
             ORDER BY statement_index DESC",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query(params![id]).map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let identity: i64 = row.get(6).map_err(|e| e.to_string())?;
        let overriding: i64 = row.get(7).map_err(|e| e.to_string())?;
        items.push(LoadedBackup {
            kind: row.get(0).map_err(|e| e.to_string())?,
            table_name: row.get(1).map_err(|e| e.to_string())?,
            columns: serde_json::from_str(&row.get::<_, String>(2).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?,
            rows: serde_json::from_str(&row.get::<_, String>(3).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?,
            key_columns: serde_json::from_str(&row.get::<_, String>(4).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?,
            write_columns: serde_json::from_str(
                &row.get::<_, String>(5).map_err(|e| e.to_string())?,
            )
            .map_err(|e| e.to_string())?,
            identity_insert: identity != 0,
            overriding_system: overriding != 0,
        });
    }
    Ok(items)
}

pub fn mark_rolled_back(conn: &Connection, id: i64) -> Result<(), String> {
    conn.execute(
        "UPDATE snapshots SET rolled_back = 1 WHERE query_id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn deletion_counts(conn: &Connection, id: Option<i64>) -> Result<[i64; 4], String> {
    conn.query_row(
        "SELECT (SELECT COUNT(*) FROM queries WHERE ?1 IS NULL OR id = ?1),
                (SELECT COUNT(*) FROM query_sets WHERE ?1 IS NULL OR query_id = ?1),
                (SELECT COUNT(*) FROM snapshots WHERE ?1 IS NULL OR query_id = ?1),
                CASE WHEN ?1 IS NULL THEN (SELECT COUNT(*) FROM events) ELSE 0 END",
        params![id],
        |row| Ok([row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?]),
    )
    .map_err(|error| error.to_string())
}

pub fn delete_confirmed(
    conn: &Connection,
    id: Option<i64>,
    expected: Option<[i64; 4]>,
) -> Result<(), String> {
    if let Some(counts) = expected {
        if deletion_counts(conn, id)? != counts {
            return Err("History changed. Review the counts and try again.".into());
        }
    }
    match id {
        Some(id) => delete_query(conn, id),
        None => clear_all(conn),
    }
}

pub fn delete_query(conn: &Connection, id: i64) -> Result<(), String> {
    conn.execute("DELETE FROM queries WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn clear_all(conn: &Connection) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM snapshots", [])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM queries", [])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM events", [])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub fn engine_label(engine: EngineKind) -> &'static str {
    match engine {
        EngineKind::Mssql => "mssql",
        EngineKind::Postgres => "postgres",
        EngineKind::Mysql => "mysql",
    }
}

struct CachedSet {
    columns_json: String,
    rows_json: String,
    rows_affected: u64,
    truncated: bool,
}

fn cache_sets(sets: &[ResultSet]) -> (Vec<CachedSet>, Vec<String>) {
    let mut notes = Vec::new();
    let cached = sets
        .iter()
        .enumerate()
        .map(|(index, set)| {
            let mut rows = set.rows.clone();
            let mut truncated = set.truncated;
            if rows.len() > MAX_CACHED_ROWS {
                let total = rows.len();
                rows.truncate(MAX_CACHED_ROWS);
                truncated = true;
                notes.push(format!(
                    "Result set {} kept the first {MAX_CACHED_ROWS} of {total} rows in history.",
                    index + 1
                ));
            }
            CachedSet {
                columns_json: serde_json::to_string(&set.columns).unwrap_or_else(|_| "[]".into()),
                rows_json: serde_json::to_string(&rows).unwrap_or_else(|_| "[]".into()),
                rows_affected: set.rows_affected,
                truncated,
            }
        })
        .collect();
    (cached, notes)
}

fn map_query(row: &rusqlite::Row<'_>) -> rusqlite::Result<HistoryQuery> {
    Ok(HistoryQuery {
        id: row.get(0)?,
        created_at: row.get(1)?,
        engine: row.get(2)?,
        server: row.get(3)?,
        database_name: row.get(4)?,
        sql: row.get(5)?,
        status: row.get(6)?,
        error: row.get(7)?,
        elapsed_ms: row.get(8)?,
        row_count: row.get(9)?,
        backup_rows: row.get(10)?,
        rollback_count: row.get(11)?,
        account: row.get(12)?,
        favorite: row.get(13)?,
        affected: row.get(14)?,
        fetched: row.get(15)?,
    })
}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn like(needle: &str) -> String {
    let escaped = needle
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

fn sql_preview(sql: &str) -> String {
    let line = sql.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() > 160 {
        format!("{}...", line.chars().take(157).collect::<String>())
    } else {
        line
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::QueryMessage;

    fn creds_sql() -> &'static str {
        "select id from orders"
    }

    fn sample<'a>(sets: &'a [ResultSet], messages: &'a [QueryMessage]) -> QueryRecord<'a> {
        QueryRecord {
            engine: EngineKind::Postgres,
            server: "localhost:5432",
            account: "alice",
            database: "appdb",
            sql: creds_sql(),
            elapsed_ms: 12,
            status: "ok",
            error: "",
            messages,
            sets,
        }
    }

    #[test]
    fn account_privacy_favorites_and_filters() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
        let sets = [ResultSet {
            columns: vec!["v".into()], rows: vec![vec![Some("private".into())]],
            rows_affected: 3, truncated: true,
        }, ResultSet { columns: vec![], rows: vec![], rows_affected: 7, truncated: false }];
        let old = record_query(&conn, sample(&sets, &[]), &[]).unwrap();
        result_policy(&conn, "postgres", "localhost:5432", "alice", Some(false)).unwrap();
        let id = record_query(&conn, sample(&sets, &[]), &[]).unwrap();
        let mut other = sample(&sets, &[]);
        other.account = "bob";
        other.elapsed_ms = 80;
        let bob = record_query(&conn, other, &[]).unwrap();
        assert_eq!(get_query(&conn, old).unwrap().result_sets.len(), 2);
        assert_eq!(get_query(&conn, bob).unwrap().result_sets.len(), 2);
        assert!(get_query(&conn, id).unwrap().result_sets.is_empty());
        conn.execute("UPDATE queries SET favorite=1, created_at='2026-01-01T20:30:00.000Z' WHERE id=?1", [id]).unwrap();
        let mut f = HistoryFilter { connection: "alice@localhost".into(), database: "appdb".into(),
            status: "ok".into(), favorites: true, from: "2026-01-01T20:30:00.000Z".into(),
            until: "2026-01-02T20:30:00.000Z".into(), ..Default::default() };
        let rows = search_queries(&conn, "orders", 1, f).unwrap();
        assert_eq!((rows[0].id, rows[0].fetched, rows[0].affected), (id, Some(3), Some(7)));
        f = HistoryFilter { until: "2026-01-01T20:30:00.000Z".into(), favorites: true, ..Default::default() };
        assert!(search_queries(&conn, "", 10, f).unwrap().is_empty());
        let slow = HistoryFilter { sort: "slow".into(), ..Default::default() };
        assert_eq!(search_queries(&conn, "", 1, slow).unwrap()[0].id, bob);
        let next = HistoryFilter { offset: 1, ..Default::default() };
        assert_eq!(search_queries(&conn, "", 1, next).unwrap()[0].id, id);
        conn.execute("UPDATE queries SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?1", [id]).unwrap();
        purge(&conn, 7).unwrap();
        assert!(get_query(&conn, id).is_err());
    }

    #[test]
    fn masking_excludes_raw_query_history_and_events() {
        let conn = open_file(std::path::Path::new(":memory:")).unwrap();
        masking_columns(&conn, Some(vec!["phone".into()])).unwrap();
        let sets = [ResultSet {
            columns: vec!["phone".into()],
            rows: vec![vec![Some("private-value".into())]],
            rows_affected: 1,
            truncated: false,
        }];
        let messages = [QueryMessage::info("private-value")];
        let mut record = sample(&sets, &messages);
        record.sql = "SELECT 'private-value' AS phone";
        record.error = "private-value";
        let id = record_query(&conn, record, &[]).unwrap();
        let detail = get_query(&conn, id).unwrap();
        assert!(detail.result_sets.is_empty());
        assert!(detail.messages.is_empty());
        assert!(list_queries(&conn, "private-value", 10).unwrap().is_empty());
        assert!(list_events(&conn, "private-value", 10).unwrap().is_empty());
        masking_columns(&conn, Some(vec![])).unwrap();
        assert!(masking_columns(&conn, None).unwrap().is_empty());
    }

    #[test]
    fn stores_query_output_without_passwords() {
        let path =
            std::env::temp_dir().join(format!("dbmanager-history-{}.db", uuid::Uuid::new_v4()));
        let conn = open_file(&path).unwrap();
        let sets = vec![ResultSet {
            columns: vec!["id".into(), "name".into()],
            rows: vec![
                vec![Some("1".into()), Some("Ada".into())],
                vec![Some("2".into()), None],
            ],
            rows_affected: 2,
            truncated: false,
        }];
        let messages = vec![QueryMessage::info("done")];
        let id = record_query(&conn, sample(&sets, &messages), &[]).unwrap();
        let listed = list_queries(&conn, "orders", 20).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].row_count, 2);
        let detail = get_query(&conn, id).unwrap();
        assert_eq!(detail.result_sets[0].rows[1][1], None);
        assert_eq!(detail.messages[0].text, "done");
        let events = list_events(&conn, "orders", 20).unwrap();
        assert_eq!(events.len(), 1);
        let columns = conn
            .prepare("PRAGMA table_info(queries)")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(columns.iter().all(|name| !name.contains("password")));
        record_query(&conn, sample(&sets, &messages), &[]).unwrap();
        assert_eq!(deletion_counts(&conn, Some(id)).unwrap(), [1, 1, 0, 0]);
        assert_eq!(deletion_counts(&conn, None).unwrap(), [2, 2, 0, 2]);
        assert!(delete_confirmed(&conn, None, Some([1, 1, 0, 1])).is_err());
        delete_confirmed(&conn, Some(id), Some([1, 1, 0, 0])).unwrap();
        assert!(get_query(&conn, id).is_err());
        assert_eq!(deletion_counts(&conn, None).unwrap(), [1, 1, 0, 2]);
        delete_confirmed(&conn, None, Some([1, 1, 0, 2])).unwrap();
        assert_eq!(deletion_counts(&conn, None).unwrap(), [0; 4]);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn retention_deletes_old_history_and_keeps_forever() {
        let path =
            std::env::temp_dir().join(format!("dbmanager-history-{}.db", uuid::Uuid::new_v4()));
        let conn = open_file(&path).unwrap();
        record_query(&conn, sample(&[], &[]), &[]).unwrap();
        log_event(&conn, "info", "connect", "Connected").unwrap();
        conn.execute(
            "UPDATE queries SET created_at = '2000-01-01T00:00:00.000Z'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE events SET created_at = '2000-01-01T00:00:00.000Z'",
            [],
        )
        .unwrap();
        purge(&conn, 0).unwrap();
        assert_eq!(list_queries(&conn, "", 20).unwrap().len(), 1);
        purge(&conn, 7).unwrap();
        assert!(list_queries(&conn, "", 20).unwrap().is_empty());
        assert!(list_events(&conn, "", 20).unwrap().is_empty());
        let saved = save_settings(&conn, 90).unwrap();
        assert_eq!(saved.history_days, 90);
        assert_eq!(load_settings(&conn).unwrap().history_days, 90);
        let assistant = save_assistant(&conn, "https://example.com/v1", "demo", "secret").unwrap();
        assert_eq!(assistant.ai_provider, "api");
        save_assistant_provider(&conn, "codex").unwrap();
        assert!(save_assistant_provider(&conn, "unknown").is_err());
        assert_eq!(load_settings(&conn).unwrap().ai_provider, "codex");
        assert_eq!(assistant.ai_model, "demo");
        assert_eq!(assistant.ai_api_key, "secret");
        let kept = save_settings(&conn, 7).unwrap();
        assert_eq!(kept.history_days, 7);
        assert_eq!(kept.ai_provider, "codex");
        assert_eq!(kept.ai_api_key, "secret");
        assert_eq!(kept.ai_base_url, "https://example.com/v1");
        assert_eq!(normalize_days(3), 30);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn caps_cached_rows() {
        let path =
            std::env::temp_dir().join(format!("dbmanager-history-{}.db", uuid::Uuid::new_v4()));
        let conn = open_file(&path).unwrap();
        let rows = (0..MAX_CACHED_ROWS + 5)
            .map(|index| vec![Some(index.to_string())])
            .collect();
        let sets = vec![ResultSet {
            columns: vec!["n".into()],
            rows,
            rows_affected: (MAX_CACHED_ROWS + 5) as u64,
            truncated: false,
        }];
        let id = record_query(&conn, sample(&sets, &[]), &[]).unwrap();
        let detail = get_query(&conn, id).unwrap();
        assert_eq!(detail.result_sets[0].rows.len(), MAX_CACHED_ROWS);
        assert!(detail.result_sets[0].truncated);
        assert_eq!(detail.query.row_count, (MAX_CACHED_ROWS + 5) as i64);
        assert!(
            detail
                .messages
                .iter()
                .any(|message| message.text.contains("first"))
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn stores_a_row_backup_and_marks_it_rolled_back() {
        let path =
            std::env::temp_dir().join(format!("dbmanager-history-{}.db", uuid::Uuid::new_v4()));
        let conn = open_file(&path).unwrap();
        let backup = NewBackup {
            statement_index: 0,
            kind: "update".into(),
            table_name: "\"users\"".into(),
            columns: vec!["id".into(), "name".into()],
            rows: vec![vec![Some("1".into()), Some("Ada".into())]],
            key_columns: vec!["id".into()],
            write_columns: vec!["name".into()],
            identity_insert: false,
            overriding_system: false,
        };
        let id = record_query(&conn, sample(&[], &[]), &[backup]).unwrap();
        let listed = list_queries(&conn, "", 20).unwrap();
        assert_eq!(listed[0].backup_rows, 1);
        assert_eq!(listed[0].rollback_count, 1);
        let detail = get_query(&conn, id).unwrap();
        assert_eq!(detail.backups.len(), 1);
        assert!(!detail.backups[0].rolled_back);
        assert_eq!(detail.backups[0].table_name, "\"users\"");
        assert_eq!(detail.backups[0].columns, ["id", "name"]);
        assert_eq!(detail.backups[0].rows[0][1].as_deref(), Some("Ada"));
        let pending = load_pending_backups(&conn, id).unwrap();
        assert_eq!(pending[0].rows[0][1].as_deref(), Some("Ada"));
        mark_rolled_back(&conn, id).unwrap();
        assert!(load_pending_backups(&conn, id).unwrap().is_empty());
        let detail = get_query(&conn, id).unwrap();
        assert!(detail.backups[0].rolled_back);
        assert_eq!(detail.query.rollback_count, 0);
        assert_eq!(detail.query.backup_rows, 1);
        assert_eq!(deletion_counts(&conn, Some(id)).unwrap(), [1, 0, 1, 0]);
        delete_query(&conn, id).unwrap();
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM snapshots", [], |row| row.get(0))
            .unwrap();
        assert_eq!(left, 0);
        let _ = std::fs::remove_file(&path);
    }
}
