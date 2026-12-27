use std::time::Duration;

use chrono::Timelike;
use futures_util::TryStreamExt;
use tiberius::{AuthMethod, Client, ColumnType, Config, EncryptionLevel, QueryItem, ToSql};
use tokio::net::TcpStream;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

use crate::model::{
    ColumnInfo, ColumnRef, Credentials, DbObject, HARD_ROW_LIMIT, QueryMessage, QueryResponse,
    ResultSet, STORE_ROW_LIMIT, parse_row_count, quote_mssql,
};

use super::Outcome;

pub type MssqlClient = Client<Compat<TcpStream>>;

pub async fn connect(creds: &Credentials, database: &str) -> Result<MssqlClient, String> {
    let mut config = Config::new();
    config.host(&creds.host);
    config.port(creds.port);
    config.authentication(authentication(creds)?);
    config.application_name("DB Manager");
    if !database.is_empty() {
        config.database(database);
    }
    if creds.trust_cert {
        config.trust_cert();
    }
    config.encryption(if creds.encrypt {
        EncryptionLevel::Required
    } else {
        EncryptionLevel::Off
    });

    let address = config.get_addr();
    let tcp = tokio::time::timeout(Duration::from_secs(20), TcpStream::connect(&address))
        .await
        .map_err(|_| "Connection timed out after 20 seconds.".to_string())?
        .map_err(|e| format!("Could not reach {address}: {e}"))?;
    tcp.set_nodelay(true).map_err(|e| e.to_string())?;

    tokio::time::timeout(
        Duration::from_secs(20),
        Client::connect(config, tcp.compat_write()),
    )
    .await
    .map_err(|_| "Connection timed out during SQL Server login.".to_string())?
    .map_err(|e| e.to_string())
}

fn authentication(creds: &Credentials) -> Result<AuthMethod, String> {
    if !creds.windows_auth {
        return Ok(AuthMethod::sql_server(&creds.username, &creds.password));
    }
    #[cfg(windows)]
    {
        Ok(AuthMethod::Integrated)
    }
    #[cfg(not(windows))]
    {
        Err("Windows Authentication requires running DB Manager on Windows. Use SQL Server Authentication on this platform.".into())
    }
}

pub async fn use_database(client: &mut MssqlClient, database: &str) -> Result<(), String> {
    if database.is_empty() {
        return Ok(());
    }
    // Client::execute sends the statement through sp_executesql. USE inside
    // that procedure does not stick, so the next query still runs in the login
    // database and index/foreign-key lookups come back empty.
    let statement = format!("USE {}", quote_mssql(database));
    exec(client, &statement).await
}

pub fn starts_with_use(sql: &str) -> bool {
    statement_words(sql).first().is_some_and(|word| word == "USE")
}

/// Extract definitions only: a full SSMS export may also create tables and insert data.
pub fn routine_update_sql(sql: &str) -> Result<(String, usize), String> {
    let mut output = Vec::new();
    let mut count = 0;
    for batch in split_go_batches(sql) {
        let words = statement_words(&batch);
        let head = words.iter().map(String::as_str).collect::<Vec<_>>();
        let kind = match head.as_slice() {
            ["CREATE", "OR", "ALTER", kind, ..] => Some(*kind),
            ["CREATE" | "ALTER", kind, ..] => Some(*kind),
            _ => None,
        };
        if matches!(kind, Some("PROC" | "PROCEDURE" | "FUNCTION" | "VIEW")) {
            let (start, end) = first_keyword_range(&batch).ok_or("Invalid routine definition.")?;
            let already_upsert = head.starts_with(&["CREATE", "OR", "ALTER"]);
            let definition = if already_upsert {
                batch
            } else {
                format!("{}CREATE OR ALTER{}", &batch[..start], &batch[end..])
            };
            output.push(definition);
            count += 1;
        } else if (head.first() == Some(&"USE")
            && head.len() <= 2
            && split_statements(&batch).len() == 1)
            || matches!(
                head.as_slice(),
                ["SET", "ANSI_NULLS" | "QUOTED_IDENTIFIER", "ON" | "OFF"]
            )
        {
            output.push(batch);
        }
    }
    if count == 0 {
        return Err("No SQL Server function, view, or procedure definitions were found. Separate definitions with GO.".into());
    }
    Ok((output.join("\nGO\n"), count))
}

pub fn module_definition(body: &str, upsert: bool) -> Result<String, String> {
    let (start, mut end) = first_keyword_range(body).ok_or("Missing module definition")?;
    let words = statement_words(body);
    let words = words.iter().map(String::as_str).collect::<Vec<_>>();
    match words.as_slice() {
        ["CREATE", "OR", "ALTER", "PROC" | "PROCEDURE" | "FUNCTION" | "VIEW", ..] => {
            for _ in 0..2 {
                end += first_keyword_range(&body[end..]).ok_or("Invalid module header")?.1;
            }
        }
        ["CREATE" | "ALTER", "PROC" | "PROCEDURE" | "FUNCTION" | "VIEW", ..] => {}
        _ => return Err("Unsupported module definition.".into()),
    }
    let verb = if upsert { "CREATE OR ALTER" } else { "ALTER" };
    Ok(format!("{}{verb}{}", &body[..start], &body[end..]))
}

#[test]
fn script_module_modes() {
    let text = "-- CREATE\nCREATE OR ALTER VIEW [dbo].[v] AS SELECT 'CREATE' AS x";
    assert_eq!(module_definition(text, false).unwrap(), "-- CREATE\nALTER VIEW [dbo].[v] AS SELECT 'CREATE' AS x");
    assert_eq!(module_definition(text, true).unwrap(), text);
    assert!(module_definition("CREATE TABLE t(id int)", true).is_err());
}

pub async fn check_upsert(client: &mut MssqlClient) -> Result<(), String> {
    let rows = query_rows(client, "SELECT 1 WHERE SERVERPROPERTY('EngineEdition') IN (5,8)
        OR CAST(SERVERPROPERTY('ProductMajorVersion') AS int)>13
        OR (CAST(SERVERPROPERTY('ProductMajorVersion') AS int)=13
        AND CAST(PARSENAME(CONVERT(varchar(50),SERVERPROPERTY('ProductVersion')),2) AS int)>=4001)", &[]).await?;
    if rows.is_empty() { return Err("CREATE OR ALTER requires SQL Server 2016 SP1 or later.".into()); }
    Ok(())
}

pub async fn script_metadata(client: &mut MssqlClient, schema: &str, name: &str, section: &str) -> Result<String, String> {
    let query = match section {
        "Indexes" => r#"
          SELECT N'CREATE '+CASE WHEN i.is_unique=1 THEN N'UNIQUE ' ELSE N'' END+i.type_desc+
            N' INDEX '+QUOTENAME(i.name)+N' ON '+@obj+N' ('+
            STUFF((SELECT N', '+QUOTENAME(c.name)+CASE WHEN k.is_descending_key=1 THEN N' DESC' ELSE N' ASC' END
              FROM sys.index_columns k JOIN sys.columns c ON c.object_id=k.object_id AND c.column_id=k.column_id
              WHERE k.object_id=i.object_id AND k.index_id=i.index_id AND k.key_ordinal>0
              ORDER BY k.key_ordinal FOR XML PATH(''),TYPE).value('.','nvarchar(max)'),1,2,N'')+N')'+
            COALESCE(N' INCLUDE ('+STUFF((SELECT N', '+QUOTENAME(c.name)
              FROM sys.index_columns k JOIN sys.columns c ON c.object_id=k.object_id AND c.column_id=k.column_id
              WHERE k.object_id=i.object_id AND k.index_id=i.index_id AND k.is_included_column=1
              ORDER BY k.index_column_id FOR XML PATH(''),TYPE).value('.','nvarchar(max)'),1,2,N'')+N')',N'')+
            CASE WHEN i.has_filter=1 THEN N' WHERE '+i.filter_definition ELSE N'' END+N';'
          FROM sys.indexes i WHERE i.object_id=@id AND i.type IN (1,2) AND i.is_primary_key=0
            AND i.is_hypothetical=0 AND i.is_disabled=0 ORDER BY i.index_id"#,
        "Permissions" => r#"
          SELECT N'IF DATABASE_PRINCIPAL_ID(N'''+REPLACE(p.name,'''','''''')+N''') IS NULL THROW 50001, ''Missing destination principal'', 1; '+
            CASE WHEN d.state='D' THEN N'DENY ' ELSE N'GRANT ' END+d.permission_name+N' ON OBJECT::'+@obj+
            N' TO '+QUOTENAME(p.name)+CASE WHEN d.state='W' THEN N' WITH GRANT OPTION' ELSE N'' END+N';'
          FROM sys.database_permissions d JOIN sys.database_principals p ON p.principal_id=d.grantee_principal_id
          WHERE d.class=1 AND d.major_id=@id AND d.minor_id=0 AND d.state IN ('G','W','D')"#,
        "Extended Properties" => r#"
          SELECT CAST(N'EXEC sys.sp_addextendedproperty @name=N''' AS nvarchar(max))+REPLACE(e.name,'''','''''')+
            N''', @value=N'''+REPLACE(CONVERT(nvarchar(max),e.value),'''','''''')+
            N''', @level0type=N''SCHEMA'', @level0name=N'''+REPLACE(@P1,'''','''''')+
            N''', @level1type=N'''+CASE WHEN o.type='U' THEN 'TABLE' WHEN o.type='V' THEN 'VIEW'
            WHEN o.type='P' THEN 'PROCEDURE' ELSE 'FUNCTION' END+N''', @level1name=N'''+REPLACE(@P2,'''','''''')+N''''+
            CASE WHEN e.minor_id=0 THEN N'' ELSE N', @level2type=N''COLUMN'', @level2name=N'''+
            REPLACE(COL_NAME(@id,e.minor_id),'''','''''')+N'''' END+N';'
          FROM sys.extended_properties e JOIN sys.objects o ON o.object_id=e.major_id
          WHERE e.class=1 AND e.major_id=@id AND SQL_VARIANT_PROPERTY(e.value,'BaseType') IN ('varchar','nvarchar','char','nchar')"#,
        _ => return Err("Unknown metadata section.".into()),
    };
    let sql = format!("DECLARE @obj nvarchar(517)=QUOTENAME(@P1)+N'.'+QUOTENAME(@P2);
        DECLARE @id int=OBJECT_ID(@obj);
        IF @id IS NULL OR ISNULL(HAS_PERMS_BY_NAME(@obj,'OBJECT','VIEW DEFINITION'),0)=0
        THROW 50000, 'VIEW DEFINITION required for scripting', 1;
        {query}");
    let rows = query_rows(client, &sql, &[&schema, &name]).await?;
    let mut output = String::new();
    for row in rows {
        output.push_str(&cell(&row, 0).ok_or("Incomplete metadata; check permissions.")?);
        output.push_str("\nGO\n");
    }
    Ok(output)
}

fn first_keyword_range(sql: &str) -> Option<(usize, usize)> {
    let mut offset = 0;
    loop {
        let rest = &sql[offset..];
        offset += rest.len()
            - rest
                .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
                .len();
        let rest = &sql[offset..];
        if rest.starts_with("--") {
            offset += rest.find('\n')? + 1;
        } else if rest.starts_with("/*") {
            let mut depth = 1;
            offset += 2;
            while depth > 0 {
                let rest = &sql[offset..];
                if rest.starts_with("/*") {
                    depth += 1;
                    offset += 2;
                } else if rest.starts_with("*/") {
                    depth -= 1;
                    offset += 2;
                } else {
                    offset += rest.chars().next()?.len_utf8();
                }
            }
        } else {
            let length = rest.bytes().take_while(u8::is_ascii_alphabetic).count();
            return (length > 0).then_some((offset, offset + length));
        }
    }
}

pub async fn list_databases(client: &mut MssqlClient) -> Result<Vec<String>, String> {
    let rows = query_rows(client, "SELECT name FROM sys.databases ORDER BY name", &[]).await?;
    Ok(rows.iter().filter_map(|row| cell(row, 0)).collect())
}

pub async fn list_objects(
    client: &mut MssqlClient,
    database: &str,
) -> Result<Vec<DbObject>, String> {
    let db = quote_mssql(database);
    let sql = format!(
        "SELECT s.name, t.name, 'table', CONVERT(varchar(19), t.create_date, 120),
                CAST((SELECT SUM(p.rows) FROM {db}.sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)) AS bigint),
                (SELECT SUM(a.total_pages) * 8192 FROM {db}.sys.partitions p
                 JOIN {db}.sys.allocation_units a ON a.container_id = CASE WHEN a.type = 2 THEN p.partition_id ELSE p.hobt_id END
                 WHERE p.object_id = t.object_id), CONVERT(varchar(19), t.modify_date, 120)
         FROM {db}.sys.tables t
         INNER JOIN {db}.sys.schemas s ON s.schema_id = t.schema_id
         WHERE t.is_ms_shipped = 0
         UNION ALL
         SELECT s.name, v.name, 'view', CONVERT(varchar(19), v.create_date, 120), CAST(NULL AS bigint), NULL, CONVERT(varchar(19), v.modify_date, 120)
         FROM {db}.sys.views v
         INNER JOIN {db}.sys.schemas s ON s.schema_id = v.schema_id
         WHERE v.is_ms_shipped = 0
         UNION ALL
         SELECT s.name, p.name, 'procedure', CONVERT(varchar(19), p.create_date, 120), CAST(NULL AS bigint), NULL, CONVERT(varchar(19), p.modify_date, 120)
         FROM {db}.sys.procedures p
         INNER JOIN {db}.sys.schemas s ON s.schema_id = p.schema_id
         WHERE p.is_ms_shipped = 0
         UNION ALL
         SELECT s.name, o.name, 'function', CONVERT(varchar(19), o.create_date, 120), CAST(NULL AS bigint), NULL, CONVERT(varchar(19), o.modify_date, 120)
         FROM {db}.sys.objects o
         INNER JOIN {db}.sys.schemas s ON s.schema_id = o.schema_id
         WHERE o.is_ms_shipped = 0 AND o.type IN ('FN', 'IF', 'TF', 'FS', 'FT')
         ORDER BY 3, 1, 2"
    );
    let rows = query_rows(client, &sql, &[]).await?;
    Ok(rows
        .iter()
        .map(|row| DbObject {
            schema: cell(row, 0).unwrap_or_default(),
            name: cell(row, 1).unwrap_or_default(),
            kind: cell(row, 2).unwrap_or_else(|| "table".into()),
            created: cell(row, 3).unwrap_or_default(),
            row_count: parse_row_count(cell(row, 4)),
            size_bytes: parse_row_count(cell(row, 5)),
            modified: cell(row, 6),
        })
        .filter(|object| !object.name.is_empty())
        .collect())
}

pub async fn backup_columns(
    client: &mut MssqlClient,
    database: &str,
    schema: Option<&str>,
    table: &str,
) -> Result<(String, String, Vec<super::backup::BackupColumn>), String> {
    let catalog = if database.is_empty() {
        "sys".to_string()
    } else {
        format!("{}.sys", quote_mssql(database))
    };
    let (schema_name, table_name) = if let Some(schema) = schema {
        (schema.to_string(), table.to_string())
    } else {
        let sql = format!(
            "SELECT s.name, t.name
             FROM {catalog}.tables t
             INNER JOIN {catalog}.schemas s ON s.schema_id = t.schema_id
             WHERE t.object_id = OBJECT_ID(@P1)"
        );
        let params: [&dyn ToSql; 1] = [&table];
        let rows = query_rows(client, &sql, &params).await?;
        let Some(row) = rows.first() else {
            return Err(format!(
                "Could not find table {table} to back it up. The statement was not run."
            ));
        };
        (
            cell(row, 0).unwrap_or_default(),
            cell(row, 1).unwrap_or_else(|| table.to_string()),
        )
    };
    if schema_name.is_empty() || table_name.is_empty() {
        return Err(format!(
            "Could not find table {table} to back it up. The statement was not run."
        ));
    }
    let sql = format!(
        "SELECT c.name,
                CASE WHEN EXISTS (
                    SELECT 1
                    FROM {catalog}.indexes i
                    INNER JOIN {catalog}.index_columns ic
                        ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                    WHERE i.is_primary_key = 1
                      AND ic.object_id = c.object_id
                      AND ic.column_id = c.column_id
                ) THEN 1 ELSE 0 END,
                CAST(c.is_identity AS int),
                CAST(c.is_computed AS int)
         FROM {catalog}.columns c
         INNER JOIN {catalog}.tables t ON t.object_id = c.object_id
         INNER JOIN {catalog}.schemas s ON s.schema_id = t.schema_id
         WHERE s.name = @P1 AND t.name = @P2
         ORDER BY c.column_id"
    );
    let params: [&dyn ToSql; 2] = [&schema_name, &table_name];
    let rows = query_rows(client, &sql, &params).await?;
    if rows.is_empty() {
        return Err(format!(
            "Could not find table {schema_name}.{table_name} to back it up. The statement was not run."
        ));
    }
    let columns = rows
        .iter()
        .map(|row| super::backup::BackupColumn {
            name: cell(row, 0).unwrap_or_default(),
            primary_key: row.try_get::<i32, _>(1).ok().flatten().unwrap_or(0) == 1,
            identity: row.try_get::<i32, _>(2).ok().flatten().unwrap_or(0) == 1,
            identity_always: false,
            generated: row.try_get::<i32, _>(3).ok().flatten().unwrap_or(0) == 1,
        })
        .collect();
    Ok((schema_name, table_name, columns))
}

pub async fn list_columns(
    client: &mut MssqlClient,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, String> {
    let db = quote_mssql(database);
    let sql = format!(
        "SELECT c.name,
                ty.name,
                CAST(c.max_length AS int),
                CAST(c.precision AS int),
                CAST(c.scale AS int),
                CAST(c.is_nullable AS int),
                CASE WHEN EXISTS (
                    SELECT 1
                    FROM {db}.sys.index_columns ic
                    INNER JOIN {db}.sys.indexes i
                        ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                    WHERE i.is_primary_key = 1
                      AND ic.object_id = c.object_id
                      AND ic.column_id = c.column_id
                ) THEN 1 ELSE 0 END
         FROM {db}.sys.columns c
         INNER JOIN {db}.sys.types ty ON c.user_type_id = ty.user_type_id
         INNER JOIN {db}.sys.objects o ON o.object_id = c.object_id
         INNER JOIN {db}.sys.schemas s ON s.schema_id = o.schema_id
         WHERE s.name = @P1 AND o.name = @P2
         ORDER BY c.column_id"
    );
    let params: [&dyn ToSql; 2] = [&schema, &table];
    let rows = query_rows(client, &sql, &params).await?;
    Ok(rows
        .iter()
        .map(|row| {
            let type_name = cell(row, 1).unwrap_or_default();
            let max_length = row.try_get::<i32, _>(2).ok().flatten().unwrap_or(0);
            let precision = row.try_get::<i32, _>(3).ok().flatten().unwrap_or(0);
            let scale = row.try_get::<i32, _>(4).ok().flatten().unwrap_or(0);
            let nullable = row.try_get::<i32, _>(5).ok().flatten().unwrap_or(1) == 1;
            let primary_key = row.try_get::<i32, _>(6).ok().flatten().unwrap_or(0) == 1;
            ColumnInfo {
                name: cell(row, 0).unwrap_or_default(),
                data_type: format_type(&type_name, max_length, precision, scale),
                nullable,
                primary_key,
            }
        })
        .collect())
}

pub async fn list_all_columns(
    client: &mut MssqlClient,
    database: &str,
) -> Result<Vec<ColumnRef>, String> {
    let db = quote_mssql(database);
    let sql = format!(
        "SELECT TOP (4000) TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE + CASE WHEN CHARACTER_MAXIMUM_LENGTH IS NULL THEN '' ELSE '(' +
            CASE WHEN CHARACTER_MAXIMUM_LENGTH=-1 THEN 'max' ELSE CONVERT(varchar(12),CHARACTER_MAXIMUM_LENGTH) END + ')' END, IS_NULLABLE
         FROM {db}.INFORMATION_SCHEMA.COLUMNS
         ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION"
    );
    let rows = query_rows(client, &sql, &[]).await?;
    Ok(rows
        .iter()
        .map(|row| ColumnRef {
            schema: cell(row, 0).unwrap_or_default(),
            table: cell(row, 1).unwrap_or_default(),
            name: cell(row, 2).unwrap_or_default(),
            data_type: cell(row, 3).unwrap_or_default(),
            nullable: cell(row, 4).map(|s| s == "YES"),
        })
        .filter(|column| !column.name.is_empty())
        .collect())
}

pub async fn rename_relation(
    client: &mut MssqlClient,
    schema: &str,
    name: &str,
    new_name: &str,
) -> Result<(), String> {
    let qualified = format!("{}.{}", quote_mssql(schema), quote_mssql(name));
    let sql = format!(
        "EXEC sp_rename {}, {}, N'OBJECT'",
        sql_nstring(&qualified),
        sql_nstring(new_name)
    );
    exec(client, &sql).await
}

pub async fn create_database(
    client: &mut MssqlClient,
    name: &str,
    collation: Option<&str>,
) -> Result<(), String> {
    let mut sql = format!("CREATE DATABASE {}", quote_mssql(name));
    if let Some(collation) = collation {
        sql.push_str(&format!(" COLLATE {collation}"));
    }
    exec(client, &sql).await
}

pub async fn rename_database(
    client: &mut MssqlClient,
    name: &str,
    new_name: &str,
) -> Result<(), String> {
    let sql = format!(
        "ALTER DATABASE {} MODIFY NAME = {}",
        quote_mssql(name),
        quote_mssql(new_name)
    );
    exec(client, &sql).await
}

pub async fn script_routine(
    client: &mut MssqlClient,
    database: &str,
    schema: &str,
    name: &str,
) -> Result<String, String> {
    let db = quote_mssql(database);
    let sql = format!(
        "SELECT m.definition
         FROM {db}.sys.sql_modules m
         INNER JOIN {db}.sys.objects o ON o.object_id = m.object_id
         INNER JOIN {db}.sys.schemas s ON s.schema_id = o.schema_id
         WHERE s.name = @P1 AND o.name = @P2"
    );
    let params: [&dyn ToSql; 2] = [&schema, &name];
    let rows = query_rows(client, &sql, &params).await?;
    let Some(row) = rows.first() else {
        return Err("Routine was not found.".into());
    };
    match cell(row, 0) {
        Some(text) if !text.is_empty() && !text.starts_with('<') => Ok(text),
        _ => Err("This routine is encrypted, so its definition cannot be scripted.".into()),
    }
}

pub async fn script_table(
    client: &mut MssqlClient,
    database: &str,
    schema: &str,
    name: &str,
) -> Result<(Vec<super::script::ScriptColumn>, Vec<String>), String> {
    let db = quote_mssql(database);
    let sql = format!(
        "SELECT c.name,
                ty.name,
                CAST(c.max_length AS int),
                CAST(c.precision AS int),
                CAST(c.scale AS int),
                CAST(c.is_nullable AS int),
                dc.definition,
                CAST(c.is_identity AS int)
         FROM {db}.sys.columns c
         INNER JOIN {db}.sys.types ty ON c.user_type_id = ty.user_type_id
         INNER JOIN {db}.sys.objects o ON o.object_id = c.object_id
         INNER JOIN {db}.sys.schemas s ON s.schema_id = o.schema_id
         LEFT JOIN {db}.sys.default_constraints dc
            ON dc.parent_object_id = c.object_id AND dc.parent_column_id = c.column_id
         WHERE s.name = @P1 AND o.name = @P2
         ORDER BY c.column_id"
    );
    let params: [&dyn ToSql; 2] = [&schema, &name];
    let rows = query_rows(client, &sql, &params).await?;
    if rows.is_empty() {
        return Err(format!("Table {schema}.{name} was not found."));
    }
    let mut columns = Vec::new();
    for row in &rows {
        let type_name = cell(row, 1).unwrap_or_else(|| "nvarchar".into());
        let max_length = row.try_get::<i32, _>(2).ok().flatten().unwrap_or(0);
        let precision = row.try_get::<i32, _>(3).ok().flatten().unwrap_or(0);
        let scale = row.try_get::<i32, _>(4).ok().flatten().unwrap_or(0);
        let nullable = row.try_get::<i32, _>(5).ok().flatten().unwrap_or(1) == 1;
        let identity = row.try_get::<i32, _>(7).ok().flatten().unwrap_or(0) == 1;
        columns.push(super::script::ScriptColumn {
            name: cell(row, 0).unwrap_or_default(),
            data_type: format_type(&type_name, max_length, precision, scale),
            nullable,
            default_sql: cell(row, 6),
            identity,
        });
    }
    let pk_sql = format!(
        "SELECT c.name
         FROM {db}.sys.indexes i
         INNER JOIN {db}.sys.index_columns ic
            ON ic.object_id = i.object_id AND ic.index_id = i.index_id
         INNER JOIN {db}.sys.columns c
            ON c.object_id = ic.object_id AND c.column_id = ic.column_id
         INNER JOIN {db}.sys.objects o ON o.object_id = i.object_id
         INNER JOIN {db}.sys.schemas s ON s.schema_id = o.schema_id
         WHERE i.is_primary_key = 1 AND s.name = @P1 AND o.name = @P2
         ORDER BY ic.key_ordinal"
    );
    let keys = query_rows(client, &pk_sql, &params).await?;
    let primary_key = keys.iter().filter_map(|row| cell(row, 0)).collect();
    Ok((columns, primary_key))
}

pub async fn foreign_keys(
    client: &mut MssqlClient,
    database: &str,
) -> Result<Vec<super::script::ForeignKey>, String> {
    let db = quote_mssql(database);
    let sql = format!(
        "SELECT fk.name, sch.name, tab.name, pc.name, rsch.name, rtab.name, rc.name,
                fk.delete_referential_action_desc, fk.update_referential_action_desc
         FROM {db}.sys.foreign_keys fk
         INNER JOIN {db}.sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
         INNER JOIN {db}.sys.tables tab ON tab.object_id = fk.parent_object_id
         INNER JOIN {db}.sys.schemas sch ON sch.schema_id = tab.schema_id
         INNER JOIN {db}.sys.columns pc
            ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id
         INNER JOIN {db}.sys.tables rtab ON rtab.object_id = fk.referenced_object_id
         INNER JOIN {db}.sys.schemas rsch ON rsch.schema_id = rtab.schema_id
         INNER JOIN {db}.sys.columns rc
            ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
         ORDER BY sch.name, tab.name, fk.name, fkc.constraint_column_id"
    );
    let rows = query_rows(client, &sql, &[]).await?;
    let mut keys: Vec<super::script::ForeignKey> = Vec::new();
    for row in &rows {
        let name = cell(row, 0).unwrap_or_default();
        let schema = cell(row, 1).unwrap_or_default();
        let table = cell(row, 2).unwrap_or_default();
        let column = cell(row, 3).unwrap_or_default();
        let ref_schema = cell(row, 4).unwrap_or_default();
        let ref_table = cell(row, 5).unwrap_or_default();
        let ref_column = cell(row, 6).unwrap_or_default();
        if name.is_empty() || column.is_empty() || ref_column.is_empty() {
            continue;
        }
        if let Some(existing) = keys
            .iter_mut()
            .find(|key| key.name == name && key.schema == schema && key.table == table)
        {
            existing.columns.push(column);
            existing.ref_columns.push(ref_column);
            continue;
        }
        keys.push(super::script::ForeignKey {
            name,
            schema,
            table,
            columns: vec![column],
            ref_schema,
            ref_table,
            ref_columns: vec![ref_column],
            on_delete: cell(row, 7).unwrap_or_default(),
            on_update: cell(row, 8).unwrap_or_default(),
        });
    }
    Ok(keys)
}

pub async fn view_dependencies(
    client: &mut MssqlClient,
    database: &str,
) -> Result<Vec<(String, String, String, String)>, String> {
    let db = quote_mssql(database);
    let sql = format!(
        "SELECT s.name, o.name, rs.name, ro.name
         FROM {db}.sys.sql_expression_dependencies d
         INNER JOIN {db}.sys.objects o ON o.object_id = d.referencing_id AND o.type = 'V'
         INNER JOIN {db}.sys.schemas s ON s.schema_id = o.schema_id
         INNER JOIN {db}.sys.objects ro ON ro.object_id = d.referenced_id AND ro.type = 'V'
         INNER JOIN {db}.sys.schemas rs ON rs.schema_id = ro.schema_id
         WHERE d.referenced_id IS NOT NULL AND o.object_id <> ro.object_id"
    );
    let rows = query_rows(client, &sql, &[]).await?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            Some((
                cell(row, 0)?,
                cell(row, 1)?,
                cell(row, 2)?,
                cell(row, 3)?,
            ))
        })
        .collect())
}

pub async fn fetch_rows(
    client: &mut MssqlClient,
    schema: &str,
    name: &str,
    limit: usize,
) -> Result<super::script::TableData, String> {
    let sql = format!(
        "SELECT TOP ({}) * FROM {}.{}",
        limit.saturating_add(1),
        quote_mssql(schema),
        quote_mssql(name)
    );
    let rows = query_rows(client, &sql, &[]).await?;
    let truncated = rows.len() > limit;
    let columns = rows
        .first()
        .map(|row| {
            row.columns()
                .iter()
                .map(|column| column.name().to_string())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let data = rows
        .iter()
        .take(limit)
        .map(|row| (0..row.len()).map(|index| cell(row, index)).collect())
        .collect();
    Ok(super::script::TableData {
        columns,
        rows: data,
        truncated,
    })
}

pub async fn full_backup(client: &mut MssqlClient, sql: &str) -> Result<(), String> {
    exec(client, sql).await
}

fn transport_err(error: impl ToString) -> String {
    let message = error.to_string();
    if super::is_connection_error(&message) {
        format!("connection lost: {message}")
    } else {
        message
    }
}

async fn exec(client: &mut MssqlClient, sql: &str) -> Result<(), String> {
    let mut stream = client.simple_query(sql).await.map_err(transport_err)?;
    while stream.try_next().await.map_err(transport_err)?.is_some() {}
    Ok(())
}

fn sql_nstring(value: &str) -> String {
    format!("N'{}'", value.replace('\'', "''"))
}

pub async fn execute(client: &mut MssqlClient, sql: &str, max_rows: usize) -> Outcome {
    // `GO` is an SSMS/sqlcmd client batch separator, not T-SQL. Split here so
    // generated scripts (CREATE DATABASE / USE / CREATE TABLE) run correctly.
    let batches = split_go_batches(sql);
    if batches.is_empty() {
        return Outcome::Done {
            response: QueryResponse {
                result_sets: Vec::new(),
                messages: vec![QueryMessage::info("Commands completed successfully.")],
                elapsed_ms: 0,
            },
            drop_connection: false,
        };
    }
    if batches.len() == 1 {
        return execute_one_batch(client, &batches[0], max_rows).await;
    }

    let mut sets = Vec::new();
    let mut messages = Vec::new();
    let mut drop_connection = false;
    for (index, batch) in batches.iter().enumerate() {
        match execute_one_batch(client, batch, max_rows).await {
            Outcome::Done {
                response,
                drop_connection: drop,
            } => {
                sets.extend(response.result_sets);
                messages.extend(response.messages);
                if drop {
                    drop_connection = true;
                    break;
                }
            }
            Outcome::Failed {
                message,
                drop_connection: drop,
            } => {
                return Outcome::Failed {
                    message: format!("Batch {}: {message}", index + 1),
                    drop_connection: drop,
                };
            }
        }
    }
    Outcome::Done {
        response: QueryResponse {
            result_sets: sets,
            messages,
            elapsed_ms: 0,
        },
        drop_connection,
    }
}

async fn execute_one_batch(client: &mut MssqlClient, sql: &str, max_rows: usize) -> Outcome {
    // Schema and module definitions require a standalone SQL batch.
    if batch_defines_module_or_schema(sql) {
        return execute_session_batch(client, sql).await;
    }
    // simple_query discards the DONE token, which is the only place SQL Server
    // reports how many rows an INSERT, UPDATE, or DELETE changed. A batch with
    // no result set can go through execute(), which keeps those counts.
    // Session state must stay on a raw batch: sp_executesql scopes USE and SET
    // to its call, and transaction control can cause error 266.
    if !batch_returns_rows(sql) {
        if batch_changes_session(sql) {
            return execute_session_batch(client, sql).await;
        }
        return execute_counted(client, sql).await;
    }
    let store_limit = max_rows.min(STORE_ROW_LIMIT).max(1);
    let mut stream = match client.simple_query(sql).await {
        Ok(stream) => stream,
        Err(error) => {
            let message = error.to_string();
            return Outcome::Failed {
                drop_connection: super::is_connection_error(&message),
                message,
            };
        }
    };

    let mut sets: Vec<ResultSet> = Vec::new();
    let mut messages = Vec::new();
    let mut current: Option<ResultSet> = None;
    let mut hard_stop = false;

    while !hard_stop {
        match stream.try_next().await {
            Ok(Some(QueryItem::Metadata(meta))) => {
                if let Some(set) = current.take() {
                    finish_set(set, &mut sets, &mut messages);
                }
                current = Some(ResultSet {
                    columns: meta
                        .columns()
                        .iter()
                        .map(|column| column.name().to_string())
                        .collect(),
                    rows: Vec::new(),
                    rows_affected: 0,
                    truncated: false,
                });
            }
            Ok(Some(QueryItem::Row(row))) => {
                let Some(set) = current.as_mut() else {
                    continue;
                };
                set.rows_affected += 1;
                if set.rows_affected > HARD_ROW_LIMIT as u64 {
                    set.rows_affected = HARD_ROW_LIMIT as u64;
                    set.truncated = true;
                    hard_stop = true;
                    break;
                }
                if set.rows.len() < store_limit {
                    let values = (0..row.columns().len())
                        .map(|index| cell(&row, index))
                        .collect();
                    set.rows.push(values);
                } else {
                    set.truncated = true;
                }
            }
            Ok(None) => break,
            Err(error) => {
                return Outcome::Failed {
                    message: error.to_string(),
                    drop_connection: true,
                };
            }
        }
    }

    if let Some(set) = current.take() {
        finish_set(set, &mut sets, &mut messages);
    }

    if sets.is_empty() {
        messages.push(QueryMessage::info("Commands completed successfully."));
    }
    if sets.iter().any(|set| set.truncated) && !hard_stop {
        messages.push(QueryMessage::warn(format!(
            "Only the first {store_limit} rows are shown."
        )));
    }
    if hard_stop {
        messages.push(QueryMessage::warn(
            "Stopped reading after 20000 rows and closed this connection. Narrow the query with TOP or WHERE.",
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

pub async fn parse(client: &mut MssqlClient, sql: &str) -> Outcome {
    if let Err(error) = client.execute("SET PARSEONLY ON", &[]).await {
        return Outcome::Failed {
            message: error.to_string(),
            drop_connection: true,
        };
    }
    let parsed = client.execute(sql, &[]).await;
    let turned_off = client.execute("SET PARSEONLY OFF", &[]).await;
    if let Err(error) = turned_off {
        return Outcome::Failed {
            message: format!(
                "{}\nAlso failed to turn PARSEONLY off: {error}",
                parsed.err().map(|e| e.to_string()).unwrap_or_default()
            ),
            drop_connection: true,
        };
    }
    match parsed {
        Ok(_) => Outcome::Done {
            response: QueryResponse {
                result_sets: Vec::new(),
                messages: vec![QueryMessage::info("Command(s) completed successfully.")],
                elapsed_ms: 0,
            },
            drop_connection: false,
        },
        Err(error) => {
            let message = error.to_string();
            Outcome::Failed {
                drop_connection: super::is_connection_error(&message),
                message,
            }
        }
    }
}

fn finish_set(set: ResultSet, sets: &mut Vec<ResultSet>, messages: &mut Vec<QueryMessage>) {
    messages.push(QueryMessage::affected(set.rows_affected));
    sets.push(set);
}

async fn execute_session_batch(client: &mut MssqlClient, sql: &str) -> Outcome {
    match exec(client, sql).await {
        Ok(()) => Outcome::Done {
            response: QueryResponse {
                result_sets: Vec::new(),
                messages: vec![QueryMessage::info("Commands completed successfully.")],
                elapsed_ms: 0,
            },
            drop_connection: false,
        },
        Err(message) => Outcome::Failed {
            drop_connection: super::is_connection_error(&message),
            message,
        },
    }
}

async fn execute_counted(client: &mut MssqlClient, sql: &str) -> Outcome {
    let result = match client.execute(sql, &[]).await {
        Ok(result) => result,
        Err(error) => {
            let message = error.to_string();
            return Outcome::Failed {
                drop_connection: super::is_connection_error(&message),
                message,
            };
        }
    };
    let counts = result.rows_affected();
    let mut sets = Vec::new();
    let mut messages = Vec::new();
    if counts.is_empty() {
        messages.push(QueryMessage::info("Commands completed successfully."));
    } else {
        for count in counts {
            messages.push(QueryMessage::affected(*count));
            sets.push(ResultSet {
                columns: Vec::new(),
                rows: Vec::new(),
                rows_affected: *count,
                truncated: false,
            });
        }
    }
    Outcome::Done {
        response: QueryResponse {
            result_sets: sets,
            messages,
            elapsed_ms: 0,
        },
        drop_connection: false,
    }
}

fn batch_defines_module_or_schema(sql: &str) -> bool {
    let words = statement_words(sql);
    let mut words = words.iter().map(String::as_str);
    match words.next() {
        Some("CREATE") => {
            let mut kind = words.next();
            if kind == Some("OR") {
                if words.next() != Some("ALTER") {
                    return false;
                }
                kind = words.next();
            }
            matches!(
                kind,
                Some("PROC" | "PROCEDURE" | "FUNCTION" | "VIEW" | "TRIGGER" | "SCHEMA")
            )
        }
        Some("ALTER") => matches!(
            words.next(),
            Some("PROC" | "PROCEDURE" | "FUNCTION" | "VIEW" | "TRIGGER")
        ),
        _ => false,
    }
}

fn batch_changes_session(sql: &str) -> bool {
    split_statements(sql).into_iter().any(|statement| {
        let words = statement_words(&statement);
        matches!(
            words.first().map(String::as_str),
            Some("BEGIN" | "COMMIT" | "ROLLBACK" | "SAVE" | "USE" | "SET")
        ) || words.windows(2).any(|words| words[0] == "SET" && words[1] == "IDENTITY_INSERT")
    })
}

/// Split SSMS/sqlcmd `GO` batch separators without sending `GO` to the server.
fn split_go_batches(sql: &str) -> Vec<String> {
    let mut batches = Vec::new();
    let mut current = String::new();
    let mut chars = sql.char_indices().peekable();
    let mut line_start = true;

    while let Some((idx, ch)) = chars.next() {
        if ch == '\n' {
            current.push(ch);
            line_start = true;
            continue;
        }
        if ch == '\r' {
            current.push(ch);
            continue;
        }
        if ch == '-' && matches!(chars.peek(), Some((_, '-'))) {
            current.push(ch);
            current.push(chars.next().map(|(_, c)| c).unwrap_or('-'));
            line_start = false;
            for (_, next) in chars.by_ref() {
                current.push(next);
                if next == '\n' {
                    line_start = true;
                    break;
                }
            }
            continue;
        }
        if ch == '/' && matches!(chars.peek(), Some((_, '*'))) {
            current.push(ch);
            current.push(chars.next().map(|(_, c)| c).unwrap_or('*'));
            line_start = false;
            while let Some((_, next)) = chars.next() {
                current.push(next);
                if next == '*' && matches!(chars.peek(), Some((_, '/'))) {
                    current.push(chars.next().map(|(_, c)| c).unwrap_or('/'));
                    break;
                }
                if next == '\n' {
                    line_start = true;
                }
            }
            continue;
        }
        if ch == '\'' {
            current.push(ch);
            line_start = false;
            while let Some((_, next)) = chars.next() {
                current.push(next);
                if next == '\'' {
                    if matches!(chars.peek(), Some((_, '\''))) {
                        current.push(chars.next().map(|(_, c)| c).unwrap_or('\''));
                        continue;
                    }
                    break;
                }
            }
            continue;
        }
        if ch == 'N' || ch == 'n' {
            if matches!(chars.peek(), Some((_, '\''))) {
                current.push(ch);
                continue;
            }
        }
        if ch == '[' {
            current.push(ch);
            line_start = false;
            for (_, next) in chars.by_ref() {
                current.push(next);
                if next == ']' {
                    break;
                }
            }
            continue;
        }
        if line_start && (ch == 'G' || ch == 'g') {
            let rest = &sql[idx..];
            let word_len = rest
                .chars()
                .take_while(|c| c.is_ascii_alphabetic())
                .map(char::len_utf8)
                .sum::<usize>();
            let word = &rest[..word_len];
            if word.eq_ignore_ascii_case("GO") {
                let after = &rest[word_len..];
                let after_trim_start = after.trim_start_matches([' ', '\t']);
                let is_sep = after_trim_start.is_empty()
                    || after_trim_start.starts_with('\n')
                    || after_trim_start.starts_with("\r\n")
                    || after_trim_start.starts_with("--");
                if is_sep {
                    // Consume through end of the GO line.
                    for (_, next) in chars.by_ref() {
                        if next == '\n' {
                            break;
                        }
                    }
                    let batch = std::mem::take(&mut current);
                    if !batch.trim().is_empty() {
                        batches.push(batch);
                    }
                    line_start = true;
                    continue;
                }
            }
        }
        current.push(ch);
        if !ch.is_whitespace() {
            line_start = false;
        }
    }

    if !current.trim().is_empty() {
        batches.push(current);
    }
    batches
}

fn batch_returns_rows(sql: &str) -> bool {
    let mut saw_statement = false;
    for statement in split_statements(sql) {
        let words = statement_words(&statement);
        let Some(first) = words.first() else {
            continue;
        };
        saw_statement = true;
        if matches!(
            first.as_str(),
            "SELECT"
                | "WITH"
                | "EXEC"
                | "EXECUTE"
                | "FETCH"
                | "OPEN"
                | "SHOW"
                | "EXPLAIN"
                | "TABLE"
                | "VALUES"
                | "IF"
                | "WHILE"
        ) {
            return true;
        }
        if matches!(first.as_str(), "INSERT" | "UPDATE" | "DELETE" | "MERGE")
            && words.iter().any(|word| word == "OUTPUT")
        {
            return true;
        }
    }
    !saw_statement
}

fn split_statements(sql: &str) -> Vec<String> {
    let mut statements = Vec::new();
    let mut current = String::new();
    let mut chars = sql.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '-' && chars.peek() == Some(&'-') {
            current.push(ch);
            current.push(chars.next().unwrap_or('-'));
            for next in chars.by_ref() {
                current.push(next);
                if next == '\n' {
                    break;
                }
            }
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'*') {
            current.push(ch);
            current.push(chars.next().unwrap_or('*'));
            while let Some(next) = chars.next() {
                current.push(next);
                if next == '*' && chars.peek() == Some(&'/') {
                    current.push(chars.next().unwrap_or('/'));
                    break;
                }
            }
            continue;
        }
        if ch == '\'' || ch == '"' {
            current.push(ch);
            while let Some(next) = chars.next() {
                current.push(next);
                if next == ch {
                    if chars.peek() == Some(&ch) {
                        current.push(chars.next().unwrap_or(ch));
                        continue;
                    }
                    break;
                }
            }
            continue;
        }
        if ch == '[' {
            current.push(ch);
            for next in chars.by_ref() {
                current.push(next);
                if next == ']' {
                    break;
                }
            }
            continue;
        }
        if ch == ';' {
            statements.push(std::mem::take(&mut current));
            continue;
        }
        current.push(ch);
    }
    if !current.trim().is_empty() {
        statements.push(current);
    }
    statements
}

fn statement_words(sql: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut chars = sql.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch.is_whitespace() {
            continue;
        }
        if ch == '-' && chars.peek() == Some(&'-') {
            chars.next();
            for next in chars.by_ref() {
                if next == '\n' {
                    break;
                }
            }
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'*') {
            chars.next();
            while let Some(next) = chars.next() {
                if next == '*' && chars.peek() == Some(&'/') {
                    chars.next();
                    break;
                }
            }
            continue;
        }
        if ch == '\'' || ch == '"' {
            while let Some(next) = chars.next() {
                if next == ch {
                    if chars.peek() == Some(&ch) {
                        chars.next();
                        continue;
                    }
                    break;
                }
            }
            continue;
        }
        if ch == '[' {
            for next in chars.by_ref() {
                if next == ']' {
                    break;
                }
            }
            continue;
        }
        if ch == '_' || ch.is_ascii_alphanumeric() {
            let mut word = String::new();
            word.push(ch);
            while let Some(next) = chars.peek().copied() {
                if next == '_' || next.is_ascii_alphanumeric() {
                    word.push(next);
                    chars.next();
                } else {
                    break;
                }
            }
            words.push(word.to_ascii_uppercase());
        }
    }
    words
}

pub async fn session_id(client: &mut MssqlClient) -> Result<i16, String> {
    let rows = query_rows(client, "SELECT CONVERT(smallint, @@SPID)", &[]).await?;
    let row = rows
        .into_iter()
        .next()
        .ok_or_else(|| "Could not read the SQL Server session id.".to_string())?;
    row.try_get::<i16, _>(0)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Could not read the SQL Server session id.".to_string())
}

pub async fn kill_session(creds: &Credentials, spid: i16) -> Result<(), String> {
    let mut client = connect(creds, &creds.database).await?;
    let sql = format!("KILL {spid}");
    exec(&mut client, &sql).await
}

async fn query_rows(
    client: &mut MssqlClient,
    sql: &str,
    params: &[&dyn ToSql],
) -> Result<Vec<tiberius::Row>, String> {
    let stream = client.query(sql, params).await.map_err(transport_err)?;
    stream.into_first_result().await.map_err(transport_err)
}

fn format_sql_datetime(value: chrono::NaiveDateTime) -> String {
    let nanos = value.nanosecond();
    if nanos == 0 {
        return value.format("%Y-%m-%d %H:%M:%S").to_string();
    }
    // datetime2 accepts at most 7 fractional digits (100ns).
    let frac = nanos / 100;
    let mut text = format!("{}.{:07}", value.format("%Y-%m-%d %H:%M:%S"), frac);
    while text.ends_with('0') {
        text.pop();
    }
    text
}

fn format_sql_time(value: chrono::NaiveTime) -> String {
    let nanos = value.nanosecond();
    if nanos == 0 {
        return value.format("%H:%M:%S").to_string();
    }
    let frac = nanos / 100;
    let mut text = format!("{}.{:07}", value.format("%H:%M:%S"), frac);
    while text.ends_with('0') {
        text.pop();
    }
    text
}

fn format_sql_offset(offset: chrono::FixedOffset) -> String {
    let total = offset.local_minus_utc();
    let sign = if total >= 0 { '+' } else { '-' };
    let abs = total.unsigned_abs();
    let hours = abs / 3600;
    let minutes = (abs % 3600) / 60;
    format!("{sign}{hours:02}:{minutes:02}")
}

fn cell(row: &tiberius::Row, index: usize) -> Option<String> {
    macro_rules! try_ty {
        ($ty:ty, $map:expr) => {
            match row.try_get::<$ty, _>(index) {
                Ok(Some(value)) => return Some($map(value)),
                Ok(None) => return None,
                Err(_) => {}
            }
        };
    }

    try_ty!(&str, |value: &str| value.to_string());
    try_ty!(&tiberius::xml::XmlData, |value: &tiberius::xml::XmlData| value.to_string());
    try_ty!(bool, |value: bool| if value {
        "1".into()
    } else {
        "0".into()
    });
    try_ty!(i32, |value: i32| value.to_string());
    try_ty!(i64, |value: i64| value.to_string());
    try_ty!(u8, |value: u8| value.to_string());
    try_ty!(i16, |value: i16| value.to_string());
    try_ty!(f64, |value: f64| value.to_string());
    try_ty!(f32, |value: f32| value.to_string());
    try_ty!(rust_decimal::Decimal, |value: rust_decimal::Decimal| {
        value.to_string()
    });
    try_ty!(uuid::Uuid, |value: uuid::Uuid| value.to_string());
    try_ty!(chrono::NaiveDateTime, |value: chrono::NaiveDateTime| {
        format_sql_datetime(value)
    });
    try_ty!(chrono::NaiveDate, |value: chrono::NaiveDate| value
        .format("%Y-%m-%d")
        .to_string());
    try_ty!(chrono::NaiveTime, |value: chrono::NaiveTime| {
        format_sql_time(value)
    });
    try_ty!(
        chrono::DateTime<chrono::FixedOffset>,
        |value: chrono::DateTime<chrono::FixedOffset>| {
            format!(
                "{} {}",
                format_sql_datetime(value.naive_local()),
                format_sql_offset(*value.offset())
            )
        }
    );
    try_ty!(chrono::DateTime<chrono::Utc>, |value: chrono::DateTime<
        chrono::Utc,
    >| {
        // Avoid RFC3339 (`T`, `Z`) — rollback INSERT/UPDATE then fails conversion.
        format!("{} +00:00", format_sql_datetime(value.naive_utc()))
    });
    try_ty!(&[u8], |bytes: &[u8]| {
        let mut hex = String::from("0x");
        for byte in bytes {
            hex.push_str(&format!("{byte:02X}"));
        }
        hex
    });

    let label = row
        .columns()
        .get(index)
        .map(|column| format!("<{:?}>", column.column_type()))
        .unwrap_or_else(|| "<unknown>".into());
    if matches!(
        row.columns().get(index).map(|column| column.column_type()),
        Some(ColumnType::Null)
    ) {
        None
    } else {
        Some(label)
    }
}

fn format_type(name: &str, max_length: i32, precision: i32, scale: i32) -> String {
    match name.to_ascii_lowercase().as_str() {
        "varchar" | "char" | "varbinary" | "binary" => {
            if max_length < 0 {
                format!("{name}(max)")
            } else {
                format!("{name}({max_length})")
            }
        }
        "nvarchar" | "nchar" => {
            if max_length < 0 {
                format!("{name}(max)")
            } else {
                format!("{name}({})", max_length / 2)
            }
        }
        "decimal" | "numeric" => format!("{name}({precision},{scale})"),
        "datetime2" | "datetimeoffset" | "time" => format!("{name}({scale})"),
        _ => name.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        batch_changes_session, batch_defines_module_or_schema, batch_returns_rows, format_type,
        split_go_batches,
    };

    #[test]
    fn temporal_types_keep_scale_zero() {
        assert_eq!(format_type("datetime2", 8, 0, 0), "datetime2(0)");
        assert_eq!(format_type("time", 5, 0, 3), "time(3)");
        assert_eq!(format_type("nvarchar", -1, 0, 0), "nvarchar(max)");
        assert_eq!(format_type("nvarchar", 100, 0, 0), "nvarchar(50)");
    }

    #[test]
    fn routine_updates_skip_table_and_data_statements() {
        let (sql, count) = super::routine_update_sql(
            "USE [master]\nGO\nCREATE DATABASE [db]\nGO\nUSE [db]\nGO\nSET ANSI_NULLS ON\nGO\nCREATE TABLE dbo.T (id int)\nGO\nINSERT dbo.T VALUES (1)\nGO\n/* Export */\nCREATE   FUNCTION dbo.f() RETURNS int AS BEGIN RETURN 1; END\nGO\nSET QUOTED_IDENTIFIER ON\nGO\nALTER PROC dbo.p AS BEGIN DELETE FROM dbo.T WHERE id = 1; END\nGO\nCREATE OR ALTER VIEW dbo.v AS SELECT 1 AS id\nGO\nDELETE FROM dbo.T WHERE id = 1\nGO\nUSE [db]; DELETE FROM dbo.T WHERE id = 2\nGO\nSET ANSI_NULLS ON; DELETE FROM dbo.T WHERE id = 3",
        ).unwrap();
        assert_eq!(count, 3);
        assert!(sql.contains("USE [db]"));
        assert!(sql.contains("SET ANSI_NULLS ON"));
        assert!(sql.contains("SET QUOTED_IDENTIFIER ON"));
        assert!(sql.contains("/* Export */\nCREATE OR ALTER   FUNCTION"));
        assert!(sql.contains("CREATE OR ALTER PROC"));
        assert!(sql.contains("CREATE OR ALTER VIEW"));
        assert!(!sql.contains("CREATE DATABASE"));
        assert!(!sql.contains("CREATE TABLE"));
        assert!(!sql.contains("INSERT dbo.T"));
        assert_eq!(
            sql.matches("DELETE FROM").count(),
            1,
            "Only the stored procedure body retains its DELETE"
        );
        assert!(super::routine_update_sql("SELECT 'CREATE PROCEDURE';").is_err());
        assert!(super::routine_update_sql("CREATE TABLE dbo.T (id int)").is_err());
    }
    #[test]
    fn explicit_initial_database_overrides_editor_database() {
        assert!(super::starts_with_use("USE [master]\r\nGO\r\nCREATE DATABASE [OmniFlow]"));
        assert!(super::starts_with_use("/* SSMS */\n-- context\nuse [master];"));
        assert!(!super::starts_with_use("SELECT 'USE master'"));
        assert!(!super::starts_with_use("SELECT 1; USE [master]"));
    }

    #[test]
    fn module_definitions_use_raw_batches() {
        for sql in [
            "CREATE PROCEDURE test AS BEGIN SELECT * FROM platform.Users; END;",
            "/* SSMS schema */\r\nCREATE SCHEMA [Auth]\r\n",
            "-- Generated\nCREATE OR ALTER PROC dbo.test AS SELECT 1;",
            "ALTER FUNCTION dbo.f() RETURNS int AS BEGIN RETURN 1; END;",
            "CREATE VIEW dbo.v AS SELECT 1 AS id;",
            "CREATE TRIGGER dbo.t ON dbo.x AFTER INSERT AS SELECT 1;",
        ] {
            assert!(batch_defines_module_or_schema(sql), "{sql}");
        }
        assert!(!batch_defines_module_or_schema(
            "CREATE TABLE dbo.t (id int);"
        ));
        assert!(!batch_defines_module_or_schema(
            "SELECT 'CREATE PROCEDURE';"
        ));
    }

    #[test]
    fn splits_ssms_go_batches_without_sending_go() {
        let batches = split_go_batches(
            "IF DB_ID(N'db') IS NULL\n    CREATE DATABASE [db];\nGO\nUSE [db];\nGO\n\nCREATE TABLE [dbo].[T]([Id] int);",
        );
        assert_eq!(batches.len(), 3);
        assert!(batches[0].contains("CREATE DATABASE"));
        assert!(!batches[0].to_ascii_uppercase().contains("\nGO"));
        assert!(batches[1].contains("USE [db]"));
        assert!(batches[2].contains("CREATE TABLE"));
        assert!(split_go_batches("SELECT 'GO'\nGO\nSELECT 1").len() >= 2);
        assert_eq!(split_go_batches("SELECT goo FROM t").len(), 1);
    }

    #[test]
    fn plain_writes_keep_their_row_counts() {
        assert!(!batch_returns_rows(
            "UPDATE dbo.Lessons SET Title = N'a' WHERE Id = 1"
        ));
        assert!(!batch_returns_rows("delete from posts where id = 4"));
        assert!(!batch_returns_rows(
            "INSERT INTO posts (title) VALUES ('select me'); UPDATE posts SET title = 'x' WHERE id = 1"
        ));
    }

    #[test]
    fn queries_and_output_still_return_rows() {
        assert!(batch_returns_rows("SELECT * FROM posts"));
        assert!(batch_returns_rows(
            "UPDATE posts SET title = 'a' WHERE id = 1; SELECT id FROM posts"
        ));
        assert!(batch_returns_rows(
            "DELETE FROM posts OUTPUT deleted.id WHERE id = 1"
        ));
        assert!(!batch_returns_rows(
            "UPDATE posts SET note = 'select this' WHERE id = 1"
        ));
    }

    #[test]
    fn transaction_control_is_not_sent_through_a_procedure() {
        assert!(batch_changes_session("BEGIN TRANSACTION"));
        assert!(batch_changes_session("COMMIT TRANSACTION"));
        assert!(batch_changes_session("ROLLBACK TRANSACTION"));
        assert!(batch_changes_session(
            "SET XACT_ABORT ON; BEGIN TRANSACTION"
        ));
        assert!(batch_changes_session(
            "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION; BEGIN TRANSACTION"
        ));
        assert!(!batch_changes_session(
            "UPDATE posts SET title = N'a' WHERE id = 1"
        ));
    }

    #[test]
    fn generated_script_preserves_session_state_between_batches() {
        let batches = split_go_batches(
            "-- Generated script\nUSE [restored];\nGO\nSET ANSI_NULLS ON;\nSET QUOTED_IDENTIFIER ON;\nGO\nCREATE TABLE dbo.T (id int);\nGO\nSET IDENTITY_INSERT dbo.T ON;\nGO\nINSERT INTO dbo.T (id) VALUES (1);",
        );
        assert_eq!(batches.len(), 5);
        for index in [0, 1, 3] {
            assert!(!batch_returns_rows(&batches[index]));
            assert!(batch_changes_session(&batches[index]));
        }
        assert!(!batch_changes_session(&batches[2]));
        assert!(!batch_changes_session(&batches[4]));
        assert!(batch_changes_session("INSERT dbo.T (id) VALUES (1)\r\nSET IDENTITY_INSERT dbo.T OFF"));
        assert!(!batch_changes_session("INSERT dbo.T (note) VALUES (N'SET IDENTITY_INSERT dbo.T OFF')"));
    }
}
