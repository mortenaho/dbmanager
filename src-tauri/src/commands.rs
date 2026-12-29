use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;

use tauri::{AppHandle, State};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::ask;
use crate::history::{self, HistoryDb, QueryRecord};
use crate::model::{
    ColumnInfo, ColumnRef, ConnectResponse, Credentials, DbObject, EngineKind, Profile,
    QueryMessage, QueryResponse, ScriptResult, default_database, display_name,
};
use crate::profiles;
use crate::state::{DbState, Session};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectPayload {
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub saved_profile_id: Option<String>,
    pub engine: EngineKind,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub windows_auth: bool,
    pub database: String,
    pub trust_cert: bool,
    pub encrypt: bool,
    pub ssl: bool,
}

async fn profile_task<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(task).await.map_err(|_| "Profile operation failed.")?
}

async fn connection_credentials(app: AppHandle, mut payload: ConnectPayload) -> Result<Credentials, String> {
    if let Some(id) = payload.saved_profile_id.take().filter(|_| payload.password.is_empty()) {
        payload = profile_task(move || {
            payload.password = profiles::password(&app, &id, &payload)?;
            Ok(payload)
        }).await?;
    }
    let host = payload.host.trim().to_string();
    let username = payload.username.trim().to_string();
    if host.is_empty() {
        return Err("Server name is required.".into());
    }
    if payload.windows_auth && payload.engine != EngineKind::Mssql {
        return Err("Windows Authentication is only supported for SQL Server.".into());
    }
    if username.is_empty() && !payload.windows_auth {
        return Err("User name is required.".into());
    }
    let port = if payload.port == 0 {
        payload.engine.default_port()
    } else {
        payload.port
    };
    let database = default_database(payload.engine, &payload.database);
    Ok(Credentials {
        engine: payload.engine,
        host,
        port,
        username,
        password: payload.password,
        windows_auth: payload.windows_auth,
        database,
        trust_cert: payload.trust_cert,
        encrypt: payload.encrypt,
        ssl: payload.ssl,
    })
}

// Return only diagnostic categories, never driver text containing user input.
const DATABASE_UNAVAILABLE: &str = "Database unavailable. Check its name and access permissions.";

fn test_connection_error(reason: &str) -> &'static str {
    let message = reason.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| message.contains(word));
    if has(&["timeout", "timed out", "10060"]) {
        "Connection timed out. Check the network and firewall."
    } else if has(&["unknown database", "cannot open database", "3d000", "1049"]) {
        DATABASE_UNAVAILABLE
    } else if has(&["login failed", "authentication failed", "access denied", "18456", "1045", "28p01", "28000"]) {
        "Authentication failed. Check the login and authentication method."
    } else if has(&["certificate", "tls", "ssl"]) {
        "Secure connection failed. Check the certificate and encryption settings."
    } else if has(&["refused", "10061", "111)"]) {
        "Connection refused. Check the port and database service."
    } else if has(&["network is unreachable", "network unreachable", "10051", "10065", "no route to host", "failed to lookup", "11001"]) {
        "Network unavailable. Check the hostname, DNS and network connection."
    } else {
        "Cannot reach or connect to the server. Check the host, network and connection settings."
    }
}

async fn open_connection(creds: &Credentials) -> Result<crate::db::EngineConn, String> {
    tokio::time::timeout(std::time::Duration::from_secs(25), crate::db::open(creds))
        .await
        .map_err(|_| "Connection timed out. Check the network and firewall.")?
        .map_err(|error| test_connection_error(&error).to_string())
}

#[tauri::command]
pub async fn test_connection(app: AppHandle, payload: ConnectPayload) -> Result<(), String> {
    let creds = connection_credentials(app, payload).await?;
    open_connection(&creds).await.map(drop)
}

#[cfg(test)]
#[test]
fn test_connection_diagnostics() {
    for (reason, category) in [
        ("Login failed for user secret", "Authentication"),
        ("Access denied for user secret", "Authentication"),
        ("Connection refused secret", "Connection refused"),
        ("os error 10051 secret", "Network unavailable"),
        ("28P01 secret", "Authentication"),
        ("Connection timed out secret", "Connection timed out"),
        ("TLS certificate secret", "Secure connection"),
        ("unknown database secret", "Database unavailable"),
        ("secret", "Cannot reach"),
    ] {
        let message = test_connection_error(reason);
        assert!(message.starts_with(category));
        assert!(!message.contains("secret"));
    }
}

#[tauri::command]
pub async fn connect(
    app: AppHandle,
    history: State<'_, HistoryDb>,
    state: State<'_, DbState>,
    payload: ConnectPayload,
) -> Result<ConnectResponse, String> {
    let read_only = payload.read_only;
    let name = payload.name.clone();
    let creds = connection_credentials(app, payload).await?;
    let engine = creds.engine;
    let host = creds.host.clone();
    let port = creds.port;
    let database = creds.database.clone();
    let username = creds.username.clone();
    let mut conn = match open_connection(&creds).await {
        Ok(conn) => conn,
        Err(error) => {
            history.note(
                "error",
                "connect",
                &format!(
                    "Failed to connect to {} {}:{}. {error}",
                    history::engine_label(engine),
                    host,
                    port
                ),
            );
            return Err(error);
        }
    };
    let databases = match crate::db::list_databases(&mut conn, &creds).await {
        Ok(items) => items,
        Err(_) => {
            if database.is_empty() {
                Vec::new()
            } else {
                vec![database.clone()]
            }
        }
    };
    let id = Uuid::new_v4().to_string();
    let name = display_name(&name, &host, port);
    let session = Arc::new(Session {
        read_only,
        creds,
        conn: Mutex::new(conn),
        active_cancel: StdMutex::new(None),
        cancelled: AtomicBool::new(false),
    });
    state.sessions.lock().await.insert(id.clone(), session);
    history.note(
        "info",
        "connect",
        &format!(
            "Connected to {} {}:{} as {}.",
            history::engine_label(engine),
            host,
            port,
            username
        ),
    );

    Ok(ConnectResponse {
        id,
        name,
        engine,
        host,
        port,
        username,
        database,
        databases,
    })
}

#[tauri::command]
pub async fn disconnect(
    history: State<'_, HistoryDb>,
    state: State<'_, DbState>,
    connection_id: String,
) -> Result<(), String> {
    if state.transactions.lock().await.values().any(|t| t.owner == connection_id) {
        return Err("Commit or roll back open transactions before disconnecting.".into());
    }
    let removed = state.sessions.lock().await.remove(&connection_id);
    if let Some(session) = removed {
        let creds = &session.creds;
        history.note(
            "info",
            "disconnect",
            &format!(
                "Disconnected from {} {}:{}.",
                history::engine_label(creds.engine),
                creds.host,
                creds.port
            ),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn list_databases(
    state: State<'_, DbState>,
    connection_id: String,
    reconnect: Option<bool>,
) -> Result<Vec<String>, String> {
    let session = session(&state, &connection_id).await?;
    let creds = session.creds.clone();
    let mut conn = session.conn.lock().await;
    if reconnect.unwrap_or(false) {
        // A network outage can leave a socket half-open without a usable
        // transport error. Manual refresh must not reuse that socket.
        *conn = crate::db::EngineConn::Closed;
        let mut creds = creds;
        *conn = match open_connection(&creds).await {
            Err(error) if error == DATABASE_UNAVAILABLE && creds.database != default_database(creds.engine, "") => {
                // Discover alternatives without changing the database selected in any tab.
                creds.database = default_database(creds.engine, "");
                open_connection(&creds).await?
            }
            result => result?,
        };
        return tokio::time::timeout(std::time::Duration::from_secs(25), crate::db::list_databases(&mut conn, &creds))
            .await
            .map_err(|_| "Database list timed out. Check the network and reconnect.")?
            .map_err(|error| test_connection_error(&error).to_string());
    }
    crate::db::list_databases(&mut conn, &creds).await
}

#[tauri::command]
pub async fn monitor_snapshot(
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
    performance: bool,
    show_text: bool,
) -> Result<QueryResponse, String> {
    let session = session(&state, &connection_id).await?;
    let creds = &session.creds;
    // Only fixed catalog queries. Never persist session samples in query history.
    let sql = match (creds.engine, performance) {
        (EngineKind::Postgres, false) => r#"
            SELECT a.pid, a.backend_start::text, a.usename, a.datname, a.state,
                   CASE WHEN l.since IS NOT NULL THEN
                     (extract(epoch FROM clock_timestamp()-l.since)*1000)::bigint END,
                   b.blocker, a.wait_event
            FROM pg_catalog.pg_stat_activity a
            LEFT JOIN LATERAL unnest(pg_catalog.pg_blocking_pids(a.pid)) b(blocker) ON true
            LEFT JOIN LATERAL (SELECT min(waitstart) AS since FROM pg_catalog.pg_locks
                               WHERE pid=a.pid AND NOT granted) l ON true
            WHERE a.pid<>pg_backend_pid() AND a.backend_type='client backend'"#.to_string(),
        (EngineKind::Mssql, false) => r#"
            SELECT s.session_id, CONVERT(varchar(33),s.login_time,126), s.login_name,
                   DB_NAME(COALESCE(r.database_id,s.database_id)), COALESCE(r.status,s.status),
                   r.wait_time, NULLIF(r.blocking_session_id,0), r.wait_type
            FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_requests r ON r.session_id=s.session_id
            WHERE s.is_user_process=1 AND s.session_id<>@@SPID"#.to_string(),
        (EngineKind::Mysql, false) => r#"
            SELECT t.PROCESSLIST_ID, t.THREAD_ID, t.PROCESSLIST_USER, t.PROCESSLIST_DB,
                   t.PROCESSLIST_COMMAND, TIMESTAMPDIFF(MICROSECOND,x.trx_wait_started,NOW(6)) DIV 1000,
                   b.PROCESSLIST_ID, t.PROCESSLIST_STATE
            FROM performance_schema.threads t
            LEFT JOIN performance_schema.data_lock_waits w ON w.REQUESTING_THREAD_ID=t.THREAD_ID
            LEFT JOIN performance_schema.threads b ON b.THREAD_ID=w.BLOCKING_THREAD_ID
            LEFT JOIN information_schema.innodb_trx x ON x.trx_mysql_thread_id=t.PROCESSLIST_ID
            WHERE t.TYPE='FOREGROUND' AND t.PROCESSLIST_ID<>CONNECTION_ID()"#.to_string(),
        (EngineKind::Mssql, true) => format!(r#"
            SELECT TOP (500) CONVERT(varchar(130),q.plan_handle,1), q.statement_start_offset,
                   DATEDIFF(second,q.last_execution_time,GETDATE()), q.last_elapsed_time/1000.0,
                   q.execution_count, q.last_worker_time/1000.0, q.last_logical_reads, {}
            FROM sys.dm_exec_query_stats q
            CROSS APPLY sys.dm_exec_sql_text(q.sql_handle) t
            CROSS APPLY sys.dm_exec_plan_attributes(q.plan_handle) p
            WHERE p.attribute='dbid' AND CONVERT(int,p.value)=DB_ID()
            ORDER BY q.last_execution_time DESC"#,
            if show_text { "SUBSTRING(t.text,q.statement_start_offset/2+1,(CASE q.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE q.statement_end_offset END-q.statement_start_offset)/2+1)" }
            else { "CAST(NULL AS nvarchar(max))" }),
        _ => return Err("Use local history for this engine.".into()),
    };
    let mut conn = session.conn.try_lock().map_err(|_| "Connection busy. Refresh when idle.")?;
    crate::db::execute_on(&mut conn, creds, &database, &sql, 5000, true).await
}

#[tauri::command]
pub async fn list_objects(
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
) -> Result<Vec<DbObject>, String> {
    let session = session(&state, &connection_id).await?;
    let creds = session.creds.clone();
    let mut conn = session.conn.lock().await;
    crate::db::list_objects(&mut conn, &creds, database.trim()).await
}

#[tauri::command]
pub async fn list_columns(
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
    schema: String,
    table: String,
) -> Result<Vec<ColumnInfo>, String> {
    let session = session(&state, &connection_id).await?;
    let creds = session.creds.clone();
    let mut conn = session.conn.lock().await;
    crate::db::list_columns(
        &mut conn,
        &creds,
        database.trim(),
        schema.trim(),
        table.trim(),
    )
    .await
}

#[tauri::command]
pub async fn list_all_columns(
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
) -> Result<Vec<ColumnRef>, String> {
    let session = session(&state, &connection_id).await?;
    let creds = session.creds.clone();
    let mut conn = session.conn.lock().await;
    crate::db::list_all_columns(&mut conn, &creds, database.trim()).await
}

#[tauri::command]
pub async fn create_database(
    history: State<'_, HistoryDb>,
    state: State<'_, DbState>,
    connection_id: String,
    name: String,
    collation: Option<String>,
) -> Result<Vec<String>, String> {
    let session = session(&state, &connection_id).await?;
    if session.read_only {
        return Err("Read-only connection. This operation is disabled.".into());
    }
    let creds = session.creds.clone();
    let mut conn = session.conn.lock().await;
    let result =
        crate::db::create_database(&mut conn, &creds, name.trim(), collation.as_deref()).await;
    match &result {
        Ok(_) => history.note("info", "database", &format!("Created database `{}`.", name.trim())),
        Err(error) => history.note("error", "database", &format!("Create database failed: {error}")),
    }
    result
}

#[tauri::command]
pub async fn rename_object(
    history: State<'_, HistoryDb>,
    state: State<'_, DbState>,
    connection_id: String,
    kind: String,
    database: String,
    schema: String,
    name: String,
    new_name: String,
) -> Result<String, String> {
    let session = session(&state, &connection_id).await?;
    if session.read_only {
        return Err("Read-only connection. This operation is disabled.".into());
    }
    let creds = session.creds.clone();
    let mut conn = session.conn.lock().await;
    let result = crate::db::rename_object(
        &mut conn,
        &creds,
        kind.trim(),
        database.trim(),
        schema.trim(),
        name.trim(),
        new_name.trim(),
    )
    .await;
    match &result {
        Ok(message) => history.note("info", "rename", message),
        Err(error) => history.note("error", "rename", &format!("Rename failed: {error}")),
    }
    result
}

#[tauri::command]
pub async fn script_routine(
    specific: Option<String>,
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
    schema: String,
    name: String,
    kind: String,
) -> Result<String, String> {
    let session = session(&state, &connection_id).await?;
    let creds = session.creds.clone();
    let mut conn = session.conn.lock().await;
    crate::db::script_routine(
        &mut conn,
        &creds,
        database.trim(),
        schema.trim(),
        name.trim(),
        kind.trim(),
        specific.as_deref(),
    )
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptObjectRef {
    pub schema: String,
    pub name: String,
    pub kind: String,
}

#[tauri::command]
pub async fn full_backup(
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
    path: String,
) -> Result<(), String> {
    let session = session(&state, &connection_id).await?;
    if session.read_only {
        return Err("Read-only connection. This operation is disabled.".into());
    }
    let mut conn = session.conn.lock().await;
    crate::db::full_backup(&mut conn, &session.creds, &database, &path).await
}

#[tauri::command]
pub async fn generate_script(
    history: State<'_, HistoryDb>,
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
    schema: String,
    name: String,
    kind: String,
    include_create: bool,
    include_data: bool,
    include_database: Option<bool>,
    include_schemas: Option<bool>,
    include_dependencies: Option<bool>,
    include_foreign_keys: Option<bool>,
    drop_mode: Option<String>,
    extras: Option<Vec<String>>,
    include_tables: Option<bool>,
    include_views: Option<bool>,
    include_procedures: Option<bool>,
    include_functions: Option<bool>,
    selected: Option<Vec<ScriptObjectRef>>,
) -> Result<ScriptResult, String> {
    let session = session(&state, &connection_id).await?;
    let creds = session.creds.clone();
    let mut conn = session.conn.lock().await;
    let mut options = crate::db::ScriptOptions::basic(include_create, include_data);
    options.include_dependencies = include_dependencies.unwrap_or(false);
    options.include_foreign_keys = include_foreign_keys.unwrap_or(true);
    options.extras = extras.unwrap_or_default();
    options.drop_mode = drop_mode.unwrap_or_default();
    if let Some(value) = include_database {
        options.include_database = value;
    }
    if let Some(value) = include_schemas {
        options.include_schemas = value;
    }
    if let Some(value) = include_tables {
        options.include_tables = value;
    }
    if let Some(value) = include_views {
        options.include_views = value;
    }
    if let Some(value) = include_procedures {
        options.include_procedures = value;
    }
    if let Some(value) = include_functions {
        options.include_functions = value;
    }
    if let Some(items) = selected {
        options.selected = Some(
            items
                .into_iter()
                .map(|item| (item.schema, item.name, item.kind))
                .collect(),
        );
    }
    let result = crate::db::generate_script(
        &mut conn,
        &creds,
        database.trim(),
        schema.trim(),
        name.trim(),
        kind.trim(),
        options,
    )
    .await;
    match &result {
        Ok(script) => history.note(
            "info",
            "script",
            &format!(
                "Generated a {} script for {} ({} bytes, {} warning(s)).",
                if include_data { "backup" } else { "schema" },
                database.trim(),
                script.sql.len(),
                script.warnings.len()
            ),
        ),
        Err(error) => history.note("error", "script", error),
    }
    result
}

#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("Choose a file path.".into());
    }
    if let Some(parent) = std::path::Path::new(path).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    std::fs::write(path, contents).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn read_text_file(path: String, max_bytes: Option<u64>) -> Result<String, String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("Choose a file path.".into());
    }
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let limit = max_bytes.unwrap_or(2_000_000);
    if meta.len() > limit {
        return Err(format!(
            "The file is too large ({} bytes). Limit is {} bytes.",
            meta.len(),
            limit
        ));
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    decode_script_text(bytes)
}

fn decode_script_text(bytes: Vec<u8>) -> Result<String, String> {
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let little_endian = bytes[0] == 0xff;
        if (bytes.len() - 2) % 2 != 0 {
            return Err("The UTF-16 script has an incomplete code unit.".into());
        }
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| {
                let pair = [pair[0], pair[1]];
                if little_endian {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            })
            .collect();
        return String::from_utf16(&units)
            .map_err(|_| "The script contains invalid UTF-16 text.".into());
    }
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    String::from_utf8(bytes.to_vec()).map_err(|_| {
        "This file is not a UTF-8 or UTF-16 text script. Open a .sql backup/script file instead.".into()
    })
}

#[tauri::command]
pub fn write_binary_file(path: String, contents_base64: String) -> Result<(), String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("Choose a file path.".into());
    }
    let bytes = decode_base64(contents_base64.trim())?;
    if let Some(parent) = std::path::Path::new(path).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    std::fs::write(path, bytes).map_err(|e| e.to_string())
}

pub(crate) fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn value(byte: u8) -> Result<u8, String> {
        match byte {
            b'A'..=b'Z' => Ok(byte - b'A'),
            b'a'..=b'z' => Ok(byte - b'a' + 26),
            b'0'..=b'9' => Ok(byte - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("The file contents are not valid.".into()),
        }
    }
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == b'=' {
        end -= 1;
    }
    if end != bytes.len() && bytes[..end].contains(&b'=') {
        return Err("The file contents are not valid.".into());
    }
    if end % 4 == 1 {
        return Err("The file contents are not valid.".into());
    }
    let mut out = Vec::with_capacity(end * 3 / 4);
    let mut index = 0;
    while index + 4 <= end {
        let a = value(bytes[index])?;
        let b = value(bytes[index + 1])?;
        let c = value(bytes[index + 2])?;
        let d = value(bytes[index + 3])?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
        out.push((c << 6) | d);
        index += 4;
    }
    let rest = end - index;
    if rest == 2 {
        let a = value(bytes[index])?;
        let b = value(bytes[index + 1])?;
        out.push((a << 2) | (b >> 4));
    } else if rest == 3 {
        let a = value(bytes[index])?;
        let b = value(bytes[index + 1])?;
        let c = value(bytes[index + 2])?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{decode_base64, decode_script_text};

    #[test]
    fn decodes_ssms_scripts() {
        let sql = "USE [master]\r\nGO\r\n-- فارسی 😀";
        for little_endian in [true, false] {
            let mut bytes = if little_endian {
                vec![0xff, 0xfe]
            } else {
                vec![0xfe, 0xff]
            };
            for unit in sql.encode_utf16() {
                bytes.extend(if little_endian {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                });
            }
            assert_eq!(decode_script_text(bytes).unwrap(), sql);
        }
        assert_eq!(decode_script_text(sql.as_bytes().to_vec()).unwrap(), sql);
        assert_eq!(
            decode_script_text(b"\xef\xbb\xbfSELECT 1".to_vec()).unwrap(),
            "SELECT 1"
        );
        assert!(decode_script_text(vec![0xff, 0xfe, 0x41]).is_err());
        assert!(decode_script_text(vec![0xff, 0xfe, 0x00, 0xd8]).is_err());
    }

    #[test]
    fn decodes_base64() {
        assert_eq!(decode_base64("YQ==").unwrap(), b"a");
        assert_eq!(decode_base64("YWI=").unwrap(), b"ab");
        assert_eq!(decode_base64("YWJj").unwrap(), b"abc");
        assert_eq!(decode_base64("AQID").unwrap(), [1, 2, 3]);
    }
}

#[tauri::command]
pub async fn begin_manual(state: State<'_, DbState>, connection_id: String, database: String) -> Result<String, String> {
    let parent = session(&state, &connection_id).await?;
    if parent.read_only { return Err("Manual transactions are unavailable in read-only mode.".into()); }
    let mut creds = parent.creds.clone();
    if !database.trim().is_empty() {
        creds.database = database.clone();
    }
    let mut conn = open_connection(&creds).await?;
    let response = crate::db::execute_on(&mut conn, &creds, &database,
        crate::db::backup::begin_sql(creds.engine), 1, true).await?;
    check_response(&response)?;
    let cancel = crate::db::capture_pinned_cancel(&mut conn, &creds, &database).await.ok();
    let id = Uuid::new_v4().to_string();
    let mut transactions = state.transactions.lock().await;
    if !state.sessions.lock().await.contains_key(&connection_id) {
        return Err("Connection closed while starting the transaction.".into());
    }
    transactions.insert(id.clone(), Arc::new(crate::state::ManualTransaction {
        owner: connection_id, database, cancel, pending: Mutex::new(Vec::new()), failed: AtomicBool::new(false),
        session: Session { creds, conn: Mutex::new(conn), read_only: false,
            active_cancel: StdMutex::new(None), cancelled: AtomicBool::new(false) },
    }));
    Ok(id)
}

fn check_response(response: &QueryResponse) -> Result<(), String> {
    if let Some(error) = response.messages.iter().find(|m| m.level == "error") {
        return Err(error.text.clone());
    }
    Ok(())
}

#[tauri::command]
pub async fn finish_manual(state: State<'_, DbState>, history: State<'_, HistoryDb>, id: String, commit: bool) -> Result<(), String> {
    let tx = state.transactions.lock().await.get(&id).cloned().ok_or("Transaction no longer exists.")?;
    let mut conn = tx.session.conn.try_lock().map_err(|_| "Wait for execution to finish.")?;
    if commit && tx.failed.load(Ordering::SeqCst) {
        return Err("Transaction failed. Roll back before continuing.".into());
    }
    let creds = &tx.session.creds;
    let sql = if commit { crate::db::backup::commit_sql(creds.engine) } else { crate::db::backup::rollback_sql(creds.engine) };
    let result = crate::db::execute_on(&mut conn, creds, &tx.database, sql, 1, false).await;
    let outcome = result.as_ref().map_err(Clone::clone).and_then(check_response);
    if commit {
        if let Err(error) = &outcome {
            tx.failed.store(true, Ordering::SeqCst);
            return Err(format!("Commit not confirmed. Verify server state. {error}"));
        }
    }
    *conn = crate::db::EngineConn::Closed;
    state.transactions.lock().await.remove(&id);
    outcome.map_err(|e| format!("Session discarded. Rollback not confirmed: {e}"))?;
    history.note("info", "transaction", &format!("{} on {}:{}", if commit { "Commit" } else { "Rollback" }, creds.host, tx.database));
    if commit {
        let pending = tx.pending.lock().await;
        let saved = history.with_conn(|db| {
            let local = db.unchecked_transaction().map_err(|e| e.to_string())?;
            for (query_id, backups) in pending.iter() {
                if local.query_row("SELECT EXISTS(SELECT 1 FROM queries WHERE id=?1)", [query_id], |r| r.get::<_, bool>(0))
                    .map_err(|e| e.to_string())? {
                    history::insert_backups(&local, *query_id, backups)?;
                }
            }
            local.commit().map_err(|e| e.to_string())
        });
        if let Err(error) = saved { return Err(format!("Transaction committed but local backup failed: {error}")); }
    }
    Ok(())
}

#[tauri::command]
pub async fn execute_sql(
    transaction_id: Option<String>,
    operation_id: Option<String>,
    history: State<'_, HistoryDb>,
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
    sql: String,
    max_rows: Option<u32>,
    update_routines: Option<bool>,
) -> Result<QueryResponse, String> {
    if sql.trim().is_empty() {
        return Err("The query is empty.".into());
    }
    let session = match session(&state, &connection_id).await {
        Ok(session) => session,
        Err(error) => {
            history.note("error", "query", &error);
            return Err(error);
        }
    };
    if session.read_only && (update_routines.unwrap_or(false) || !crate::db::guard::read_only_select(&sql)) {
        return Err("Read-only connection. Only a single SELECT is allowed.".into());
    }
    let database = database.trim();
    let (sql, updated_routines) = if update_routines.unwrap_or(false) {
        let (sql, count) = crate::db::routine_update_sql(session.creds.engine, &sql)?;
        (sql, Some(count))
    } else {
        (sql, None)
    };
    if let Some(warning) = crate::db::guard::unconditional_write_warning(&sql) {
        return blocked_write(&history, &session.creds, database, &sql, warning);
    }
    let plans = match crate::db::backup::plan_writes(session.creds.engine, &sql) {
        Ok(plans) => plans,
        Err(message) => return blocked_write(&history, &session.creds, database, &sql, message),
    };
    let creds = session.creds.clone();
    let started = Instant::now();
    if let Some(id) = transaction_id {
        let tx = state.transactions.lock().await.get(&id).cloned().ok_or("Transaction no longer exists.")?;
        if tx.owner != connection_id || tx.database != database { return Err("Transaction target is locked.".into()); }
        crate::db::backup::check_manual_sql(creds.engine, &sql)?;
        let mut conn = tx.session.conn.try_lock().map_err(|_| "Transaction is busy.")?;
        if tx.failed.load(Ordering::SeqCst) { return Err("Roll back the failed transaction first.".into()); }
        *tx.session.active_cancel.lock().unwrap_or_else(|e| e.into_inner()) = tx.cancel.clone().map(|cancel| (operation_id, cancel));
        let mut backups = Vec::new();
        let result = async {
            for plan in &plans {
                backups.push(crate::db::capture_backup(&mut conn, &creds, database, plan, true).await?);
            }
            if tx.session.cancelled.load(Ordering::SeqCst) { return Err("Query cancelled.".into()); }
            let response = crate::db::execute_on(&mut conn, &creds, database, &sql, max_rows.unwrap_or(5000) as usize, false).await?;
            check_response(&response)?;
            if matches!(*conn, crate::db::EngineConn::Closed) {
                return Err("Transaction connection lost. Verify server state before retrying.".into());
            }
            Ok(response)
        }.await;
        let result = finish_cancel(&tx.session, &mut conn, result);
        if result.is_err() { tx.failed.store(true, Ordering::SeqCst); }
        if let Ok(mut response) = result {
            response.elapsed_ms = started.elapsed().as_millis();
            response.messages.push(QueryMessage::info("Manual transaction: changes are pending until commit."));
            if let Some(id) = remember(&history, &creds, database, &sql, response.elapsed_ms, Ok(&response), &[]) {
                if !backups.is_empty() {
                    tx.pending.lock().await.push((id, history_backups(&backups)));
                }
            } else if !backups.is_empty() {
                tx.failed.store(true, Ordering::SeqCst);
                return Err("Cannot record recovery data. Roll back this transaction.".into());
            }
            return Ok(response);
        }
        return finish_query(&history, &creds, result, database, &sql, started, &[]);
    }
    let mut conn = session.conn.lock().await;
    arm_cancel(&session, &mut conn, database, operation_id).await;
    let result = execute_sql_locked(
        &history,
        &creds,
        &mut conn,
        database,
        &sql,
        max_rows,
        &plans,
        started,
    )
    .await;
    let mut response = finish_cancel(&session, &mut conn, result)?;
    if let Some(count) = updated_routines {
        response.messages.insert(0, crate::model::QueryMessage::info(format!(
            "Updated {count} function/view/procedure definitions. Table creation and data statements were skipped."
        )));
    }
    Ok(response)
}

async fn execute_sql_locked(
    history: &HistoryDb,
    creds: &Credentials,
    conn: &mut crate::db::EngineConn,
    database: &str,
    sql: &str,
    max_rows: Option<u32>,
    plans: &[crate::db::backup::WritePlan],
    started: Instant,
) -> Result<QueryResponse, String> {
    if plans.is_empty() {
        return finish_query(
            history,
            creds,
            crate::db::execute(
                conn,
                creds,
                database,
                sql,
                max_rows.unwrap_or(5_000) as usize,
            )
            .await,
            database,
            sql,
            started,
            &[],
        );
    }
    let lock_rows = !crate::db::backup::batch_controls_transaction(sql);
    if lock_rows {
        if let Err(error) = crate::db::execute_on(
            conn,
            creds,
            database,
            crate::db::backup::begin_sql(creds.engine),
            1,
            true,
        )
        .await
        {
            return blocked_write(
                history,
                creds,
                database,
                sql,
                format!(
                    "Could not start a backup transaction, so the statement was not run. {error}"
                ),
            );
        }
    }
    let mut backups = Vec::new();
    for plan in plans {
        match crate::db::capture_backup(conn, creds, database, plan, lock_rows).await {
            Ok(backup) => backups.push(backup),
            Err(error) => {
                if lock_rows {
                    let _ = crate::db::execute_on(
                        conn,
                        creds,
                        database,
                        crate::db::backup::rollback_sql(creds.engine),
                        1,
                        false,
                    )
                    .await;
                }
                return blocked_write(history, creds, database, sql, error);
            }
        }
    }
    let executed = match crate::db::execute_on(
        conn,
        creds,
        database,
        sql,
        max_rows.unwrap_or(5_000) as usize,
        !lock_rows,
    )
    .await
    {
        Err(error) => {
            if lock_rows {
                if let Err(rollback_error) = crate::db::execute_on(
                    conn,
                    creds,
                    database,
                    crate::db::backup::rollback_sql(creds.engine),
                    1,
                    false,
                )
                .await
                {
                    return finish_query(
                        history,
                        creds,
                        Err(format!(
                            "{error}\nAlso failed to undo the backup transaction: {rollback_error}"
                        )),
                        database,
                        sql,
                        started,
                        &[],
                    );
                }
            }
            return finish_query(history, creds, Err(error), database, sql, started, &[]);
        }
        Ok(response) => response,
    };
    if lock_rows {
        if let Err(error) = crate::db::execute_on(
            conn,
            creds,
            database,
            crate::db::backup::commit_sql(creds.engine),
            1,
            false,
        )
        .await
        {
            let _ = crate::db::execute_on(
                conn,
                creds,
                database,
                crate::db::backup::rollback_sql(creds.engine),
                1,
                false,
            )
            .await;
            return finish_query(history, creds, Err(error), database, sql, started, &[]);
        }
    }
    finish_query(
        history,
        creds,
        Ok(executed),
        database,
        sql,
        started,
        &backups,
    )
}

#[tauri::command]
pub async fn cancel_sql(
    operation_id: Option<String>,
    state: State<'_, DbState>,
    connection_id: String,
) -> Result<(), String> {
    let tx = state.transactions.lock().await.get(&connection_id).cloned();
    let parent;
    let session = if let Some(tx) = &tx {
        &tx.session
    } else {
        parent = session(&state, &connection_id).await?;
        &*parent
    };
    let cancel = {
        let mut slot = session.active_cancel.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(slot.as_ref(), Some((id, _)) if *id == operation_id) {
            return Err("This operation is not currently cancellable.".into());
        }
        session.cancelled.store(true, Ordering::SeqCst);
        slot.take().unwrap().1
    };
    crate::db::cancel_query(cancel, &session.creds).await
}

fn finish_query(
    history: &HistoryDb,
    creds: &Credentials,
    executed: Result<QueryResponse, String>,
    database: &str,
    sql: &str,
    started: Instant,
    backups: &[crate::db::backup::RowBackup],
) -> Result<QueryResponse, String> {
    match executed {
        Ok(mut response) => {
            let note = crate::db::backup::summary(backups);
            if !note.is_empty() {
                response.messages.insert(0, QueryMessage::info(note));
            }
            let elapsed = started.elapsed().as_millis();
            response.elapsed_ms = elapsed;
            response.messages.push(QueryMessage::info(format!(
                "Completion time: {}",
                chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f")
            )));
            remember(
                history,
                creds,
                database,
                sql,
                elapsed,
                Ok(&response),
                backups,
            );
            Ok(response)
        }
        Err(error) => {
            remember(
                history,
                creds,
                database,
                sql,
                started.elapsed().as_millis(),
                Err(error.as_str()),
                &[],
            );
            Err(error)
        }
    }
}

fn blocked_write(
    history: &HistoryDb,
    creds: &Credentials,
    database: &str,
    sql: &str,
    warning: String,
) -> Result<QueryResponse, String> {
    let response = QueryResponse {
        result_sets: Vec::new(),
        messages: vec![QueryMessage::warn(warning)],
        elapsed_ms: 0,
    };
    remember(history, creds, database, sql, 0, Ok(&response), &[]);
    Ok(response)
}

#[tauri::command]
pub async fn rollback_history(
    reviewed: Option<Vec<crate::model::ResultSet>>,
    history: State<'_, HistoryDb>,
    state: State<'_, DbState>,
    connection_id: String,
    id: i64,
) -> Result<QueryResponse, String> {
    let detail = history.with_conn(|conn| history::get_query(conn, id))?;
    if detail.backups.is_empty() || detail.backups.iter().all(|backup| backup.rolled_back) {
        return Err("This history entry has no backup to roll back.".into());
    }
    let session = session(&state, &connection_id).await?;
    if session.read_only {
        return Err("Read-only connection. This operation is disabled.".into());
    }
    let creds = session.creds.clone();
    let server = format!("{}:{}", creds.host, creds.port);
    if detail.query.account.as_deref() != Some(creds.username.as_str()) {
        return Err("The original account could not be verified. Select the original login.".into());
    }
    if server != detail.query.server || history::engine_label(creds.engine) != detail.query.engine {
        return Err(format!(
            "Connect to {} ({}) before rolling back this change.",
            detail.query.server, detail.query.engine
        ));
    }
    let loaded = history.with_conn(|conn| history::load_pending_backups(conn, id))?;
    let images = loaded
        .iter()
        .map(|item| crate::db::backup::RowBackup {
            statement_index: 0,
            kind: if item.kind == "delete" {
                crate::db::backup::WriteKind::Delete
            } else {
                crate::db::backup::WriteKind::Update
            },
            table_sql: item.table_name.clone(),
            columns: item.columns.clone(),
            rows: item.rows.clone(),
            key_columns: item.key_columns.clone(),
            write_columns: item.write_columns.clone(),
            identity_insert: item.identity_insert,
            overriding_system: item.overriding_system,
        })
        .collect::<Vec<_>>();
    if images.is_empty() { return Err("The backup expired or was already restored.".into()); }
    let database = detail.query.database_name.clone();
    let mut conn = open_connection(&creds).await?;
    let mut current = Vec::new();
    let lock = reviewed.is_some();
    if lock {
        let response = crate::db::execute_on(
            &mut conn,
            &creds,
            &database,
            crate::db::backup::begin_restore_sql(creds.engine),
            1,
            true,
        )
        .await
        .map_err(|error| format!("Could not start the restore. {error}"))?;
        check_response(&response)?;
    }
    for image in &images {
        let mut set = crate::model::ResultSet { columns: image.columns.clone(), rows: Vec::new(), rows_affected: 0, truncated: false };
        for sql in crate::db::backup::review_sql(creds.engine, image, lock)? {
            let response = crate::db::execute_on(&mut conn, &creds, &database, &sql, 101, !lock).await?;
            check_response(&response)?;
            let grid = response.result_sets.into_iter().find(|s| !s.columns.is_empty());
            if let Some(grid) = grid {
                if grid.truncated || grid.columns != image.columns { return Err("Table structure changed. Restore stopped.".into()); }
                set.rows.extend(grid.rows);
            }
        }
        let expected = if image.kind == crate::db::backup::WriteKind::Delete { 0 } else { image.rows.len() };
        if set.rows.len() != expected {
            return Err(format!("Restore conflict in {}: rows were removed or keys reused.", image.table_sql));
        }
        set.rows_affected = set.rows.len() as u64;
        current.push(set);
    }
    let Some(reviewed) = reviewed else {
        return Ok(QueryResponse { result_sets: current, messages: vec![], elapsed_ms: 0 });
    };
    if reviewed.len() != current.len() || reviewed.iter().zip(&current).any(|(a,b)| a.columns != b.columns || a.rows != b.rows) {
        return Err("Rows changed after preview. Review the current values again.".into());
    }
    if history.with_conn(|conn| history::load_pending_backups(conn, id))?.len() != images.len() {
        return Err("The backup expired or was already restored.".into());
    }
    let statements = crate::db::backup::restore_statements(creds.engine, &images);
    let script = statements.join(";\n");
    if !script.trim().is_empty() {
        if let Err(error) =
            crate::db::execute_on(&mut conn, &creds, &database, &script, 1, false).await.and_then(|response| check_response(&response))
        {
            let _ = crate::db::execute_on(
                &mut conn,
                &creds,
                &database,
                crate::db::backup::rollback_sql(creds.engine),
                1,
                false,
            )
            .await;
            return Err(format!(
                "Restore failed. Verify the database state before retrying. {error}"
            ));
        }
    }
    if let Err(error) = crate::db::execute_on(
        &mut conn,
        &creds,
        &database,
        crate::db::backup::commit_sql(creds.engine),
        1,
        false,
    )
    .await
    .and_then(|response| check_response(&response))
    {
        let _ = crate::db::execute_on(
            &mut conn,
            &creds,
            &database,
            crate::db::backup::rollback_sql(creds.engine),
            1,
            false,
        )
        .await;
        return Err(format!("Restore commit not confirmed. Verify server state before retrying. {error}"));
    }
    history.with_conn(|conn| history::mark_rolled_back(conn, id))?;
    let rows: usize = images.iter().map(|image| image.rows.len()).sum();
    history.note(
        "info",
        "rollback",
        &format!("Rolled back history {id} on {database} ({rows} rows)"),
    );
    Ok(QueryResponse {
        result_sets: Vec::new(),
        messages: vec![QueryMessage::info(format!(
            "Restored {rows} backed-up rows in {database}."
        ))],
        elapsed_ms: 0,
    })
}

#[tauri::command]
pub async fn parse_sql(
    operation_id: Option<String>,
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
    sql: String,
) -> Result<QueryResponse, String> {
    if sql.trim().is_empty() {
        return Err("The query is empty.".into());
    }
    let session = session(&state, &connection_id).await?;
    if session.read_only && !crate::db::guard::read_only_select(&sql) {
        return Err("Read-only connection. Only a single SELECT is allowed.".into());
    }
    let creds = session.creds.clone();
    let started = Instant::now();
    let database = database.trim();
    let mut conn = session.conn.lock().await;
    arm_cancel(&session, &mut conn, database, operation_id).await;
    let result = async {
        let mut response = crate::db::parse(&mut conn, &creds, database, &sql).await?;
        response.elapsed_ms = started.elapsed().as_millis();
        response.messages.push(QueryMessage::info(format!(
            "Completion time: {}",
            chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f")
        )));
        Ok(response)
    }
    .await;
    finish_cancel(&session, &mut conn, result)
}

#[tauri::command]
pub async fn load_profiles(app: AppHandle) -> Result<Vec<Profile>, String> {
    profile_task(move || profiles::load(&app)).await
}

#[tauri::command]
pub async fn save_profile(
    app: AppHandle, state: State<'_, DbState>, connection_id: String, mut profile: Profile,
) -> Result<Profile, String> {
    let connected = session(&state, &connection_id).await?;
    let creds = &connected.creds;
    profile.read_only = connected.read_only;
    profile.engine = creds.engine;
    profile.username = creds.username.clone();
    profile.host = creds.host.clone();
    profile.port = creds.port;
    profile.windows_auth = creds.windows_auth;
    profile.trust_cert = creds.trust_cert;
    profile.ssl = creds.ssl;
    profile.encrypt = creds.encrypt;
    profile.password = if profile.remember_password { creds.password.clone() } else { String::new() };
    profile_task(move || profiles::save_one(&app, profile)).await
}

#[tauri::command]
pub async fn organize_profiles(app: AppHandle, changes: Vec<profiles::Organization>) -> Result<Vec<Profile>, String> {
    profile_task(move || profiles::organize(&app, changes)).await
}

#[tauri::command]
pub async fn delete_profile(app: AppHandle, id: String) -> Result<(), String> {
    profile_task(move || profiles::delete(&app, &id)).await
}

fn history_backups(backups: &[crate::db::backup::RowBackup]) -> Vec<history::NewBackup> {
    backups
        .iter()
        .map(|backup| history::NewBackup {
            statement_index: backup.statement_index as i64,
            kind: match backup.kind {
                crate::db::backup::WriteKind::Update => "update".into(),
                crate::db::backup::WriteKind::Delete => "delete".into(),
            },
            table_name: backup.table_sql.clone(),
            columns: backup.columns.clone(),
            rows: backup.rows.clone(),
            key_columns: backup.key_columns.clone(),
            write_columns: backup.write_columns.clone(),
            identity_insert: backup.identity_insert,
            overriding_system: backup.overriding_system,
        })
        .collect::<Vec<_>>()
}

fn remember(
    history: &HistoryDb,
    creds: &Credentials,
    database: &str,
    sql: &str,
    elapsed_ms: u128,
    outcome: Result<&QueryResponse, &str>,
    backups: &[crate::db::backup::RowBackup],
) -> Option<i64> {
    let server = format!("{}:{}", creds.host, creds.port);
    let stored = history_backups(backups);
    match outcome {
        Ok(response) => {
            let failed = response
                .messages
                .iter()
                .any(|message| message.level == "error");
            let blocked = !failed
                && response.result_sets.is_empty()
                && response
                    .messages
                    .iter()
                    .any(|message| message.level == "warn");
            let error = response
                .messages
                .iter()
                .find(|message| message.level == "error" || (blocked && message.level == "warn"))
                .map(|message| message.text.as_str())
                .unwrap_or("");
            let record = QueryRecord {
                engine: creds.engine,
                server: &server,
                account: &creds.username,
                database,
                sql,
                elapsed_ms,
                status: if failed {
                    "error"
                } else if blocked {
                    "blocked"
                } else {
                    "ok"
                },
                error,
                messages: &response.messages,
                sets: &response.result_sets,
            };
            history.remember_with(record, &stored)
        }
        Err(error) => {
            let messages = vec![QueryMessage {
                level: "error".into(),
                text: error.to_string(),
            }];
            history.remember_with(QueryRecord {
                engine: creds.engine,
                server: &server,
                account: &creds.username,
                database,
                sql,
                elapsed_ms,
                status: "error",
                error,
                messages: &messages,
                sets: &[],
            }, &[])
        }
    }
}

#[tauri::command]
pub async fn history_result_policy(
    history: State<'_, HistoryDb>, state: State<'_, DbState>, connection_id: String, enabled: Option<bool>,
) -> Result<bool, String> {
    let s = session(&state, &connection_id).await?;
    let c = &s.creds;
    history.with_conn(|conn| history::result_policy(conn, history::engine_label(c.engine),
        &format!("{}:{}", c.host, c.port), &c.username, enabled))
}

#[tauri::command]
pub fn favorite_history(history: State<'_, HistoryDb>, id: i64, favorite: bool) -> Result<(), String> {
    history.with_conn(|conn| {
        let changed = conn.execute("UPDATE queries SET favorite=?1 WHERE id=?2", rusqlite::params![favorite, id])
            .map_err(|e| e.to_string())?;
        if changed == 0 { return Err("History entry no longer exists.".into()); }
        Ok(())
    })
}

#[tauri::command]
pub fn list_history(
    filters: Option<history::HistoryFilter>,
    history: State<'_, HistoryDb>,
    needle: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<history::HistoryQuery>, String> {
    history.with_conn(|conn| {
        history::search_queries(
            conn,
            needle.as_deref().unwrap_or(""),
            limit.unwrap_or(200) as i64,
            filters.unwrap_or_default(),
        )
    })
}

#[tauri::command]
pub fn get_history(
    history: State<'_, HistoryDb>,
    id: i64,
) -> Result<history::HistoryDetail, String> {
    history.with_conn(|conn| history::get_query(conn, id))
}

#[tauri::command]
pub fn history_deletion_counts(
    history: State<'_, HistoryDb>,
    id: Option<i64>,
) -> Result<[i64; 4], String> {
    history.with_conn(|conn| history::deletion_counts(conn, id))
}

#[tauri::command]
pub fn delete_history(
    history: State<'_, HistoryDb>,
    id: i64,
    expected: Option<[i64; 4]>,
) -> Result<(), String> {
    history.with_conn(|conn| history::delete_confirmed(conn, Some(id), expected))
}

#[tauri::command]
pub fn clear_history(history: State<'_, HistoryDb>, expected: Option<[i64; 4]>) -> Result<(), String> {
    history.with_conn(|conn| history::delete_confirmed(conn, None, expected))
}

#[tauri::command]
pub fn list_events(
    history: State<'_, HistoryDb>,
    needle: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<history::AppEvent>, String> {
    history.with_conn(|conn| {
        history::list_events(
            conn,
            needle.as_deref().unwrap_or(""),
            limit.unwrap_or(200) as i64,
        )
    })
}

#[tauri::command]
pub fn log_event(
    history: State<'_, HistoryDb>,
    level: String,
    kind: String,
    message: String,
) -> Result<(), String> {
    history.with_conn(|conn| history::log_event(conn, &level, &kind, &message))
}

#[tauri::command]
pub fn masking_columns(history: State<'_, HistoryDb>, names: Option<Vec<String>>) -> Result<Vec<String>, String> {
    history.with_conn(|conn| history::masking_columns(conn, names))
}

#[tauri::command]
pub fn load_settings(history: State<'_, HistoryDb>) -> Result<history::AppSettings, String> {
    history.with_conn(history::load_settings)
}

#[tauri::command]
pub fn save_settings(
    history: State<'_, HistoryDb>,
    history_days: u32,
    ai_base_url: Option<String>,
    ai_model: Option<String>,
    ai_api_key: Option<String>,
    ai_provider: Option<String>,
) -> Result<history::AppSettings, String> {
    history.with_conn(|conn| {
        if let Some(provider) = ai_provider.as_deref() {
            history::save_assistant_provider(conn, provider)?;
        }
        history::save_settings(conn, history_days)?;
        if ai_base_url.is_some() || ai_model.is_some() || ai_api_key.is_some() {
            let current = history::load_settings(conn)?;
            history::save_assistant(
                conn,
                ai_base_url.as_deref().unwrap_or(&current.ai_base_url),
                ai_model.as_deref().unwrap_or(&current.ai_model),
                ai_api_key.as_deref().unwrap_or(&current.ai_api_key),
            )
        } else {
            history::load_settings(conn)
        }
    })
}

#[tauri::command]
pub async fn ask_sql(
    history: State<'_, HistoryDb>,
    engine: String,
    database: String,
    schema: String,
    question: String,
    provider: String,
    base_url: String,
    model: String,
) -> Result<ask::AskReply, String> {
    let settings = history.with_conn(history::load_settings)?;
    if !history.with_conn(|conn| history::masking_columns(conn, None))?.is_empty() {
        return Err("AI is disabled by Data Masking.".into());
    }
    if settings.ai_provider != provider || settings.ai_base_url != base_url || settings.ai_model != model {
        return Err("Assistant settings changed. Preview the request again.".into());
    }
    if settings.ai_provider == "codex" {
        ask::complete_codex(&engine, &database, &schema, &question).await
    } else {
        tauri::async_runtime::spawn_blocking(move || {
            ask::complete(&settings, &engine, &database, &schema, &question)
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

async fn session(state: &DbState, id: &str) -> Result<Arc<Session>, String> {
    state
        .sessions
        .lock()
        .await
        .get(id)
        .cloned()
        .ok_or_else(|| "This connection is closed. Connect to the server again.".to_string())
}

async fn arm_cancel(session: &Session, conn: &mut crate::db::EngineConn, database: &str, operation_id: Option<String>) {
    session.cancelled.store(false, Ordering::SeqCst);
    if let Ok(cancel) = crate::db::capture_cancel(conn, &session.creds, database).await {
        if let Ok(mut slot) = session.active_cancel.lock() {
            *slot = Some((operation_id, cancel));
        }
    }
}

fn finish_cancel(
    session: &Session,
    conn: &mut crate::db::EngineConn,
    result: Result<QueryResponse, String>,
) -> Result<QueryResponse, String> {
    if let Ok(mut slot) = session.active_cancel.lock() {
        *slot = None;
    }
    if session.cancelled.swap(false, Ordering::SeqCst) {
        if matches!(conn, crate::db::EngineConn::Mssql(_)) {
            *conn = crate::db::EngineConn::Closed;
        }
        return match result {
            Ok(response) => Ok(response),
            Err(error) => Err(format!("Cancellation requested. Verify server state. {error}")),
        };
    }
    result
}
