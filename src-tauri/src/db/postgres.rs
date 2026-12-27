use std::collections::HashMap;
use std::time::Duration;

use futures_util::TryStreamExt;
use tokio_postgres::{Client, NoTls, SimpleQueryMessage};

use crate::model::{
    ColumnInfo, ColumnRef, Credentials, DbObject, HARD_ROW_LIMIT, QueryMessage, QueryResponse,
    ResultSet, STORE_ROW_LIMIT, quote_pg,
};

use super::Outcome;

fn connection_error(error: tokio_postgres::Error) -> String {
    use std::error::Error;
    let mut cause = error.source();
    while let Some(source) = cause {
        if let Some(io) = source.downcast_ref::<std::io::Error>() {
            match io.kind() {
                std::io::ErrorKind::ConnectionRefused => return "Connection refused.".into(),
                std::io::ErrorKind::TimedOut => return "Connection timed out.".into(),
                _ => {}
            }
        }
        cause = source.source();
    }
    match error.code().map(|code| code.code()) {
        Some("28P01" | "28000") => "PostgreSQL authentication failed.".into(),
        Some("3D000") => "Unknown database.".into(),
        _ => error.to_string(),
    }
}

pub async fn connect(creds: &Credentials, database: &str) -> Result<Client, String> {
    let mut config = tokio_postgres::Config::new();
    config.host(&creds.host);
    config.port(creds.port);
    config.user(&creds.username);
    config.password(&creds.password);
    config.dbname(database);
    config.application_name("DB Manager");

    if creds.ssl {
        let mut builder = native_tls::TlsConnector::builder();
        if creds.trust_cert {
            builder.danger_accept_invalid_certs(true);
        }
        let tls = builder
            .build()
            .map_err(|e| format!("TLS setup failed: {e}"))?;
        let connector = postgres_native_tls::MakeTlsConnector::new(tls);
        let (client, connection) =
            tokio::time::timeout(Duration::from_secs(20), config.connect(connector))
                .await
                .map_err(|_| "Connection timed out after 20 seconds.".to_string())?
                .map_err(connection_error)?;
        tokio::spawn(async move {
            if let Err(error) = connection.await {
                eprintln!("postgres connection closed: {error}");
            }
        });
        Ok(client)
    } else {
        let (client, connection) =
            tokio::time::timeout(Duration::from_secs(20), config.connect(NoTls))
                .await
                .map_err(|_| "Connection timed out after 20 seconds.".to_string())?
                .map_err(connection_error)?;
        tokio::spawn(async move {
            if let Err(error) = connection.await {
                eprintln!("postgres connection closed: {error}");
            }
        });
        Ok(client)
    }
}

pub async fn ensure<'a>(
    map: &'a mut HashMap<String, Client>,
    creds: &Credentials,
    database: &str,
) -> Result<&'a Client, String> {
    if map.get(database).is_some_and(Client::is_closed) {
        map.remove(database);
    }
    if !map.contains_key(database) {
        let client = connect(creds, database).await?;
        map.insert(database.to_string(), client);
    }
    Ok(map
        .get(database)
        .expect("postgres client was just inserted"))
}

pub async fn list_databases(client: &Client) -> Result<Vec<String>, String> {
    let rows = client
        .query(
            "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;
    rows.iter()
        .map(|row| row.try_get::<_, String>(0).map_err(|e| e.to_string()))
        .collect()
}

pub async fn list_objects(client: &Client) -> Result<Vec<DbObject>, String> {
    let rows = client
        .query(
            "SELECT n.nspname, c.relname,
                    CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' ELSE 'table' END,
                    CASE WHEN c.relkind IN ('r', 'm') AND c.reltuples >= 0 THEN c.reltuples::bigint ELSE NULL END,
                    CASE WHEN c.relkind IN ('r', 'm') AND has_table_privilege(c.oid, 'SELECT') THEN pg_total_relation_size(c.oid) END
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p', 'v', 'm')
               AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             ORDER BY 3, 1, 2",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;

    let mut objects: Vec<DbObject> = rows
        .iter()
        .map(|row| {
            Ok(DbObject {
                schema: row.try_get(0).map_err(|e| e.to_string())?,
                name: row.try_get(1).map_err(|e| e.to_string())?,
                kind: row.try_get(2).map_err(|e| e.to_string())?,
                created: String::new(),
                row_count: row.try_get(3).unwrap_or(None),
                size_bytes: row.try_get(4).unwrap_or(None),
                modified: None,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;

    if let Ok(routines) = client
        .query(
            "SELECT DISTINCT n.nspname, p.proname,
                    CASE WHEN p.prokind = 'p' THEN 'procedure' ELSE 'function' END
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE p.prokind IN ('f', 'p')
               AND n.nspname NOT IN ('pg_catalog', 'information_schema')
             ORDER BY 3, 1, 2",
            &[],
        )
        .await
    {
        for row in routines {
            objects.push(DbObject::plain(
                row.try_get::<_, String>(0).unwrap_or_default(),
                row.try_get::<_, String>(1).unwrap_or_default(),
                row.try_get::<_, String>(2)
                    .unwrap_or_else(|_| "function".into()),
            ));
        }
        objects.retain(|object| !object.name.is_empty());
    }

    Ok(objects)
}

pub async fn list_all_columns(client: &Client) -> Result<Vec<ColumnRef>, String> {
    let rows = client
        .query(
            "SELECT table_schema, table_name, column_name, data_type || COALESCE('(' || character_maximum_length::text || ')',''), is_nullable
             FROM information_schema.columns
             WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
             ORDER BY table_schema, table_name, ordinal_position
             LIMIT 4000",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;
    rows.iter()
        .map(|row| {
            Ok(ColumnRef {
                schema: row.try_get(0).map_err(|e| e.to_string())?,
                table: row.try_get(1).map_err(|e| e.to_string())?,
                name: row.try_get(2).map_err(|e| e.to_string())?,
                data_type: row.try_get(3).map_err(|e| e.to_string())?,
                nullable: row.try_get::<_, String>(4).ok().map(|s| s == "YES"),
            })
        })
        .collect()
}

pub async fn rename_relation(
    client: &Client,
    schema: &str,
    name: &str,
    new_name: &str,
) -> Result<(), String> {
    let sql = format!(
        "ALTER TABLE {}.{} RENAME TO {}",
        quote_pg(schema),
        quote_pg(name),
        quote_pg(new_name)
    );
    client.batch_execute(&sql).await.map_err(|e| e.to_string())
}

pub async fn rename_database(client: &Client, name: &str, new_name: &str) -> Result<(), String> {
    let sql = format!(
        "ALTER DATABASE {} RENAME TO {}",
        quote_pg(name),
        quote_pg(new_name)
    );
    client.batch_execute(&sql).await.map_err(|e| e.to_string())
}

pub async fn create_database(
    client: &Client,
    name: &str,
    encoding: Option<&str>,
) -> Result<(), String> {
    let mut sql = format!("CREATE DATABASE {}", quote_pg(name));
    if let Some(encoding) = encoding {
        sql.push_str(&format!(" TEMPLATE template0 ENCODING '{encoding}'"));
    }
    client.batch_execute(&sql).await.map_err(|e| e.to_string())
}

pub async fn script_routine(
    client: &Client,
    schema: &str,
    name: &str,
    kind: &str,
    specific: Option<&str>,
) -> Result<String, String> {
    let prokind = if kind == "procedure" { "p" } else { "f" };
    let rows = client
        .query(
            "SELECT pg_get_functiondef(p.oid)
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind::text = $3
               AND ($4::text IS NULL OR p.proname || '_' || p.oid::text = $4)
             ORDER BY p.oid",
            &[&schema, &name, &prokind, &specific],
        )
        .await
        .map_err(|e| e.to_string())?;
    if rows.is_empty() {
        return Err("Routine was not found.".into());
    }
    let mut parts = Vec::new();
    for row in &rows {
        parts.push(row.try_get::<_, String>(0).map_err(|e| e.to_string())?);
    }
    Ok(parts.join("\n\n"))
}

pub async fn script_table(
    client: &Client,
    schema: &str,
    name: &str,
) -> Result<(Vec<super::script::ScriptColumn>, Vec<String>), String> {
    let rows = client
        .query(
            "SELECT a.attname,
                    pg_catalog.format_type(a.atttypid, a.atttypmod),
                    a.attnotnull,
                    pg_get_expr(d.adbin, d.adrelid),
                    a.attidentity
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
             LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
             WHERE n.nspname = $1 AND c.relname = $2
             ORDER BY a.attnum",
            &[&schema, &name],
        )
        .await
        .map_err(|e| e.to_string())?;
    if rows.is_empty() {
        return Err(format!("Table {schema}.{name} was not found."));
    }
    let mut columns = Vec::new();
    for row in &rows {
        let not_null: bool = row.try_get(2).unwrap_or(false);
        let default_sql: Option<String> = row.try_get(3).unwrap_or(None);
        let identity_mode: String = row.try_get(4).unwrap_or_default();
        columns.push(super::script::ScriptColumn {
            name: row.try_get::<_, String>(0).map_err(|e| e.to_string())?,
            data_type: row
                .try_get::<_, String>(1)
                .unwrap_or_else(|_| "text".into()),
            nullable: !not_null,
            default_sql,
            identity: !identity_mode.is_empty(),
        });
    }
    let keys = client
        .query(
            "SELECT a.attname
             FROM pg_index i
             JOIN pg_class c ON c.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
             WHERE i.indisprimary AND n.nspname = $1 AND c.relname = $2
             ORDER BY k.ord",
            &[&schema, &name],
        )
        .await
        .map_err(|e| e.to_string())?;
    let primary_key = keys
        .iter()
        .filter_map(|row| row.try_get::<_, String>(0).ok())
        .collect();
    Ok((columns, primary_key))
}

pub async fn foreign_keys(client: &Client) -> Result<Vec<super::script::ForeignKey>, String> {
    let rows = client
        .query(
            "SELECT n.nspname, c.relname, con.conname,
                    pg_get_constraintdef(con.oid, true),
                    nf.nspname, cf.relname
             FROM pg_constraint con
             JOIN pg_class c ON c.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_class cf ON cf.oid = con.confrelid
             JOIN pg_namespace nf ON nf.oid = cf.relnamespace
             WHERE con.contype = 'f'
             ORDER BY n.nspname, c.relname, con.conname",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut keys = Vec::new();
    for row in &rows {
        let definition: String = row.try_get(3).unwrap_or_default();
        let (columns, refs, actions) = split_pg_foreign_key(&definition);
        if columns.is_empty() {
            continue;
        }
        keys.push(super::script::ForeignKey {
            name: row.try_get::<_, String>(2).unwrap_or_default(),
            schema: row.try_get::<_, String>(0).unwrap_or_default(),
            table: row.try_get::<_, String>(1).unwrap_or_default(),
            columns,
            ref_schema: row.try_get::<_, String>(4).unwrap_or_default(),
            ref_table: row.try_get::<_, String>(5).unwrap_or_default(),
            ref_columns: refs,
            on_delete: actions.0,
            on_update: actions.1,
        });
    }
    Ok(keys)
}

fn split_pg_foreign_key(definition: &str) -> (Vec<String>, Vec<String>, (String, String)) {
    let upper = definition.to_ascii_uppercase();
    let Some(fk) = upper.find("FOREIGN KEY") else {
        return (Vec::new(), Vec::new(), (String::new(), String::new()));
    };
    let body = &definition[fk..];
    let columns = names_in_parens(body);
    let rest = body.find(')').map(|index| &body[index + 1..]).unwrap_or("");
    let refs = names_in_parens(rest);
    let upper_rest = rest.to_ascii_uppercase();
    let on_delete = pg_action(&upper_rest, "ON DELETE");
    let on_update = pg_action(&upper_rest, "ON UPDATE");
    (columns, refs, (on_delete, on_update))
}

fn names_in_parens(text: &str) -> Vec<String> {
    let Some(start) = text.find('(') else {
        return Vec::new();
    };
    let Some(end) = text[start + 1..].find(')') else {
        return Vec::new();
    };
    text[start + 1..start + 1 + end]
        .split(',')
        .map(|part| part.trim().trim_matches('"').to_string())
        .filter(|part| !part.is_empty())
        .collect()
}

fn pg_action(upper: &str, label: &str) -> String {
    let Some(index) = upper.find(label) else {
        return String::new();
    };
    let words = upper[index + label.len()..].split_whitespace().take(2);
    let mut action = String::new();
    for word in words {
        if word == "ON" {
            break;
        }
        if !action.is_empty() {
            action.push('_');
        }
        action.push_str(word);
    }
    action
}

pub async fn script_view(client: &Client, schema: &str, name: &str) -> Result<String, String> {
    let rows = client
        .query(
            "SELECT pg_get_viewdef(c.oid, true)
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('v', 'm')",
            &[&schema, &name],
        )
        .await
        .map_err(|e| e.to_string())?;
    let Some(row) = rows.first() else {
        return Err(format!("View {schema}.{name} was not found."));
    };
    let definition: String = row.try_get(0).map_err(|e| e.to_string())?;
    Ok(format!(
        "CREATE OR REPLACE VIEW {}.{} AS\n{definition}",
        quote_pg(schema),
        quote_pg(name)
    ))
}

pub async fn fetch_rows(
    client: &Client,
    schema: &str,
    name: &str,
    limit: usize,
) -> Result<super::script::TableData, String> {
    let sql = format!(
        "SELECT to_jsonb(t) FROM (SELECT * FROM {}.{} LIMIT $1) AS t",
        quote_pg(schema),
        quote_pg(name)
    );
    let cap = (limit as i64).saturating_add(1);
    let rows = client
        .query(&sql, &[&cap])
        .await
        .map_err(|e| e.to_string())?;
    let truncated = rows.len() > limit;
    let mut columns = Vec::new();
    let mut data = Vec::new();
    for row in rows.iter().take(limit) {
        let value: serde_json::Value = row.try_get(0).map_err(|e| e.to_string())?;
        let Some(object) = value.as_object() else {
            continue;
        };
        if columns.is_empty() {
            columns = object.keys().cloned().collect();
        }
        data.push(
            columns
                .iter()
                .map(|column| json_cell(object.get(column)))
                .collect(),
        );
    }
    Ok(super::script::TableData {
        columns,
        rows: data,
        truncated,
    })
}

fn json_cell(value: Option<&serde_json::Value>) -> Option<String> {
    match value {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(text)) => Some(text.clone()),
        Some(serde_json::Value::Bool(value)) => Some(if *value {
            "true".into()
        } else {
            "false".into()
        }),
        Some(other) => Some(other.to_string()),
    }
}

pub async fn resolve_backup_table(
    client: &Client,
    parts: &[String],
) -> Result<(String, String), String> {
    let (schema, table) =
        match parts {
            [table] => (String::new(), table.clone()),
            [schema, table] => (schema.clone(), table.clone()),
            _ => return Err(
                "PostgreSQL backups support schema.table names only. The statement was not run."
                    .into(),
            ),
        };
    let rows = client
        .query(
            "SELECT n.nspname::text, c.relname::text
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relname = $2
               AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
               AND (
                    ($1 <> '' AND n.nspname = $1)
                    OR ($1 = '' AND n.nspname = ANY (current_schemas(true)))
               )
             ORDER BY array_position(current_schemas(true), n.nspname)
             LIMIT 1",
            &[&schema, &table],
        )
        .await
        .map_err(|e| e.to_string())?;
    if rows.is_empty() {
        let shown = if schema.is_empty() {
            table
        } else {
            format!("{schema}.{table}")
        };
        return Err(format!(
            "Could not find table {shown} to back it up. The statement was not run."
        ));
    }
    Ok((
        rows[0].try_get(0).map_err(|e| e.to_string())?,
        rows[0].try_get(1).map_err(|e| e.to_string())?,
    ))
}

pub async fn backup_columns(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<Vec<super::backup::BackupColumn>, String> {
    let rows = client
        .query(
            "SELECT a.attname::text,
                    EXISTS (
                        SELECT 1 FROM pg_index i
                        WHERE i.indrelid = a.attrelid
                          AND i.indisprimary
                          AND a.attnum = ANY (i.indkey)
                    ),
                    CASE a.attidentity WHEN 'a' THEN 'a' WHEN 'd' THEN 'd' ELSE '' END,
                    CASE WHEN a.attgenerated = 's' THEN 's' ELSE '' END
             FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1
               AND c.relname = $2
               AND a.attnum > 0
               AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&schema, &table],
        )
        .await
        .map_err(|e| e.to_string())?;
    if rows.is_empty() {
        return Err(format!(
            "Could not read columns for {schema}.{table}. The statement was not run."
        ));
    }
    rows.iter()
        .map(|row| {
            let identity: String = row.try_get(2).map_err(|e| e.to_string())?;
            let generated: String = row.try_get(3).map_err(|e| e.to_string())?;
            Ok(super::backup::BackupColumn {
                name: row.try_get(0).map_err(|e| e.to_string())?,
                primary_key: row.try_get(1).map_err(|e| e.to_string())?,
                identity: identity == "a" || identity == "d",
                identity_always: identity == "a",
                generated: generated == "s",
            })
        })
        .collect()
}

pub async fn list_columns(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, String> {
    let rows = client
        .query(
            "SELECT a.attname,
                    pg_catalog.format_type(a.atttypid, a.atttypmod),
                    NOT a.attnotnull,
                    EXISTS (
                        SELECT 1 FROM pg_index i
                        WHERE i.indrelid = a.attrelid
                          AND i.indisprimary
                          AND a.attnum = ANY (i.indkey)
                    )
             FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1
               AND c.relname = $2
               AND a.attnum > 0
               AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&schema, &table],
        )
        .await
        .map_err(|e| e.to_string())?;

    rows.iter()
        .map(|row| {
            Ok(ColumnInfo {
                name: row.try_get(0).map_err(|e| e.to_string())?,
                data_type: row.try_get(1).map_err(|e| e.to_string())?,
                nullable: row.try_get(2).map_err(|e| e.to_string())?,
                primary_key: row.try_get(3).map_err(|e| e.to_string())?,
            })
        })
        .collect()
}

pub async fn execute(client: &Client, sql: &str, max_rows: usize) -> Outcome {
    let store_limit = max_rows.min(STORE_ROW_LIMIT).max(1);
    let stream = match client.simple_query_raw(sql).await {
        Ok(stream) => stream,
        Err(error) => {
            return Outcome::Failed {
                message: error.to_string(),
                drop_connection: error.is_closed() || super::is_connection_error(&error.to_string()),
            };
        }
    };
    let mut stream = std::pin::pin!(stream);

    let mut sets: Vec<ResultSet> = Vec::new();
    let mut messages = Vec::new();
    let mut current: Option<ResultSet> = None;
    let mut read_rows = 0usize;
    let mut hard_stop = false;

    loop {
        if hard_stop {
            break;
        }
        let message = match stream.try_next().await {
            Ok(Some(message)) => message,
            Ok(None) => break,
            Err(error) => {
                return Outcome::Failed {
                    message: error.to_string(),
                    drop_connection: error.is_closed()
                        || super::is_connection_error(&error.to_string()),
                };
            }
        };

        match message {
            SimpleQueryMessage::RowDescription(columns) => {
                if let Some(set) = current.take() {
                    sets.push(set);
                }
                current = Some(ResultSet {
                    columns: columns
                        .iter()
                        .map(|column| column.name().to_string())
                        .collect(),
                    rows: Vec::new(),
                    rows_affected: 0,
                    truncated: false,
                });
            }
            SimpleQueryMessage::Row(row) => {
                read_rows += 1;
                if read_rows > HARD_ROW_LIMIT {
                    hard_stop = true;
                    if let Some(set) = current.as_mut() {
                        set.truncated = true;
                        set.rows_affected = HARD_ROW_LIMIT as u64;
                    }
                    break;
                }
                if let Some(set) = current.as_mut() {
                    if set.rows.len() < store_limit {
                        let values = (0..row.len())
                            .map(|index| row.get(index).map(|value| value.to_string()))
                            .collect();
                        set.rows.push(values);
                    } else {
                        set.truncated = true;
                    }
                }
            }
            SimpleQueryMessage::CommandComplete(count) => {
                if let Some(mut set) = current.take() {
                    set.rows_affected = count;
                    let shown = if set.columns.is_empty() {
                        count
                    } else {
                        set.rows.len() as u64
                    };
                    messages.push(QueryMessage::affected(shown));
                    sets.push(set);
                } else {
                    messages.push(QueryMessage::affected(count));
                    sets.push(ResultSet {
                        columns: Vec::new(),
                        rows: Vec::new(),
                        rows_affected: count,
                        truncated: false,
                    });
                }
            }
            _ => {}
        }
    }

    if let Some(set) = current.take() {
        sets.push(set);
    }

    if sets.iter().any(|set| set.truncated) && !hard_stop {
        messages.push(QueryMessage::warn(format!(
            "Only the first {store_limit} rows are shown."
        )));
    }
    if hard_stop {
        messages.push(QueryMessage::warn(
            "Stopped reading after 20000 rows and closed this connection. Narrow the query with LIMIT or WHERE.",
        ));
    }

    Outcome::Done {
        response: QueryResponse {
            result_sets: sets,
            messages,
            elapsed_ms: 0,
        },
        drop_connection: hard_stop,
    }
}

pub async fn parse(client: &Client, sql: &str) -> Outcome {
    match client.prepare(sql).await {
        Ok(_) => Outcome::Done {
            response: QueryResponse {
                result_sets: Vec::new(),
                messages: vec![QueryMessage::info("Command(s) completed successfully.")],
                elapsed_ms: 0,
            },
            drop_connection: false,
        },
        Err(error) => Outcome::Failed {
            message: error.to_string(),
            drop_connection: error.is_closed() || super::is_connection_error(&error.to_string()),
        },
    }
}

pub async fn cancel_query(
    token: &tokio_postgres::CancelToken,
    ssl: bool,
    trust_cert: bool,
) -> Result<(), String> {
    if ssl {
        let mut builder = native_tls::TlsConnector::builder();
        if trust_cert {
            builder.danger_accept_invalid_certs(true);
        }
        let tls = builder
            .build()
            .map_err(|e| format!("TLS setup failed: {e}"))?;
        let connector = postgres_native_tls::MakeTlsConnector::new(tls);
        token
            .cancel_query(connector)
            .await
            .map_err(|e| e.to_string())
    } else {
        token.cancel_query(NoTls).await.map_err(|e| e.to_string())
    }
}
