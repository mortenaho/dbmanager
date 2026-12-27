use crate::db;
use crate::model::{EngineKind, ResultSet};
use crate::state::DbState;
use tauri::State;

// Fixed catalog reads: do not log definitions or parameter defaults as user queries.
fn metadata_sql(engine: EngineKind, parameters: bool) -> &'static str {
    match (engine, parameters) {
        (EngineKind::Mssql, false) => "
            SELECT fk.name, SCHEMA_NAME(t.schema_id), t.name, c.name,
                   SCHEMA_NAME(r.schema_id), r.name, rc.name
            FROM sys.foreign_key_columns f
            JOIN sys.foreign_keys fk ON fk.object_id=f.constraint_object_id
            JOIN sys.tables t ON t.object_id=f.parent_object_id
            JOIN sys.columns c ON c.object_id=t.object_id AND c.column_id=f.parent_column_id
            JOIN sys.tables r ON r.object_id=f.referenced_object_id
            JOIN sys.columns rc ON rc.object_id=r.object_id AND rc.column_id=f.referenced_column_id
            ORDER BY fk.object_id,f.constraint_column_id",
        (EngineKind::Postgres, false) => "
            SELECT f.conname,n.nspname,t.relname,c.attname,m.nspname,r.relname,d.attname
            FROM pg_constraint f JOIN pg_class t ON t.oid=f.conrelid
            JOIN pg_class r ON r.oid=f.confrelid
            JOIN pg_namespace n ON n.oid=t.relnamespace
            JOIN pg_namespace m ON m.oid=r.relnamespace
            CROSS JOIN LATERAL generate_subscripts(f.conkey,1) k(i)
            JOIN pg_attribute c ON c.attrelid=t.oid AND c.attnum=f.conkey[k.i]
            JOIN pg_attribute d ON d.attrelid=r.oid AND d.attnum=f.confkey[k.i]
            WHERE f.contype='f' AND has_table_privilege(t.oid,'SELECT')
            AND has_table_privilege(r.oid,'SELECT') ORDER BY f.oid,k.i",
        (EngineKind::Mysql, false) => "
            SELECT constraint_name,table_schema,table_name,column_name,
                   referenced_table_schema,referenced_table_name,referenced_column_name
            FROM information_schema.key_column_usage
            WHERE table_schema=DATABASE() AND referenced_table_schema=DATABASE()
            ORDER BY table_name,constraint_name,ordinal_position",
        (EngineKind::Mssql, true) => "
            SELECT SCHEMA_NAME(o.schema_id),o.name,o.object_id,p.name,TYPE_NAME(p.user_type_id),
                   CASE WHEN p.has_default_value=1 THEN CONVERT(nvarchar(4000),p.default_value) END
            FROM sys.objects o JOIN sys.parameters p ON p.object_id=o.object_id
            WHERE o.is_ms_shipped=0 AND p.parameter_id>0 ORDER BY o.object_id,p.parameter_id",
        (EngineKind::Postgres, true) => "
            SELECT r.routine_schema,r.routine_name,r.specific_name,p.parameter_name,p.data_type,p.parameter_default
            FROM information_schema.routines r LEFT JOIN information_schema.parameters p
              ON p.specific_schema=r.specific_schema AND p.specific_name=r.specific_name
            WHERE r.routine_schema NOT IN ('pg_catalog','information_schema')
            ORDER BY r.routine_schema,r.specific_name,p.ordinal_position",
        (EngineKind::Mysql, true) => "
            SELECT specific_schema,specific_name,routine_type,parameter_name,dtd_identifier,NULL
            FROM information_schema.parameters WHERE specific_schema=DATABASE() AND ordinal_position>0
            ORDER BY specific_name,routine_type,ordinal_position",
    }
}

#[tauri::command]
pub async fn editor_metadata(
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
) -> Result<Vec<ResultSet>, String> {
    let session = state.sessions.lock().await.get(&connection_id).cloned().ok_or("Connection closed.")?;
    let mut conn = session.conn.lock().await;
    let mut sets = Vec::new();
    for parameters in [false, true] {
        let sql = metadata_sql(session.creds.engine, parameters);
        let response = db::execute(&mut conn, &session.creds, &database, sql, 20_000).await?;
        let set = response.result_sets.into_iter().find(|s| !s.columns.is_empty())
            .ok_or("Catalog unavailable. Check metadata permissions.")?;
        if set.truncated { return Err("Catalog is incomplete.".into()); }
        sets.push(set);
    }
    Ok(sets)
}

#[tauri::command]
pub async fn query_plan(
    state: State<'_, DbState>,
    connection_id: String,
    database: String,
    sql: String,
    actual: bool,
) -> Result<String, String> {
    let session = state.sessions.lock().await.get(&connection_id).cloned().ok_or("Connection closed.")?;
    if !db::guard::read_only_select(&sql) || sql.lines().any(|l| l.trim().eq_ignore_ascii_case("go")) {
        return Err("Plans require one SELECT without batch separators or write operations.".into());
    }
    // Never leave SHOWPLAN or profiling flags on a shared editor session.
    let mut creds = session.creds.clone();
    creds.database = database.clone();
    let mut conn = db::open(&creds).await?;
    let query = match creds.engine {
        EngineKind::Mssql => {
            let mode = if actual { "SET STATISTICS XML ON" } else { "SET SHOWPLAN_XML ON" };
            let setup = db::execute(&mut conn, &creds, &database, mode, 1).await?;
            if let Some(error) = setup.messages.iter().find(|m| m.level == "error") {
                return Err(error.text.clone());
            }
            sql
        }
        EngineKind::Postgres => format!("EXPLAIN (ANALYZE {}, FORMAT JSON) {sql}", if actual { "TRUE" } else { "FALSE" }),
        EngineKind::Mysql if actual => format!("EXPLAIN ANALYZE {sql}"),
        EngineKind::Mysql => format!("EXPLAIN FORMAT=JSON {sql}"),
    };
    let result = db::execute_on(&mut conn, &creds, &database, &query, 1, false).await?;
    if let Some(error) = result.messages.iter().find(|m| m.level == "error") {
        return Err(error.text.clone());
    }
    let text = result.result_sets.iter().rev()
        .filter_map(|s| s.rows.first()?.first()?.as_deref())
        .find(|s| !s.is_empty() && (creds.engine != EngineKind::Mssql || s.contains("ShowPlanXML")))
        .ok_or("No execution plan returned. Check engine support and plan permissions.")?;
    Ok(text.to_owned())
}
