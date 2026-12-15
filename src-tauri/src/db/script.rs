use crate::model::{EngineKind, quote_mssql, quote_mysql, quote_pg};

pub const SCRIPT_ROW_LIMIT: usize = 5_000;

pub struct TableData {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct ScriptColumn {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub default_sql: Option<String>,
    pub identity: bool,
}

pub fn qualify(engine: EngineKind, schema: &str, name: &str) -> String {
    match engine {
        EngineKind::Mysql => quote_mysql(name),
        EngineKind::Postgres => format!("{}.{}", quote_pg(schema), quote_pg(name)),
        EngineKind::Mssql => format!("{}.{}", quote_mssql(schema), quote_mssql(name)),
    }
}

pub fn quote_ident(engine: EngineKind, name: &str) -> String {
    match engine {
        EngineKind::Mysql => quote_mysql(name),
        EngineKind::Postgres => quote_pg(name),
        EngineKind::Mssql => quote_mssql(name),
    }
}

pub fn sql_value(engine: EngineKind, value: Option<&str>) -> String {
    let Some(value) = value else {
        return "NULL".into();
    };
    // Binary cells are formatted as 0xHH. Quoting them makes SQL Server and MySQL reject the INSERT.
    if matches!(engine, EngineKind::Mssql | EngineKind::Mysql) && is_hex_literal(value) {
        return format!("0x{}", &value[2..]);
    }
    match engine {
        EngineKind::Mssql => format!("N'{}'", value.replace('\'', "''")),
        EngineKind::Postgres => format!("'{}'", value.replace('\'', "''")),
        EngineKind::Mysql => format!("'{}'", value.replace('\\', "\\\\").replace('\'', "''")),
    }
}

fn sql_cell(engine: EngineKind, value: Option<&str>, data_type: Option<&str>) -> String {
    if engine == EngineKind::Mssql {
        if let (Some(data_type), Some(value)) = (data_type, value) {
            if let Some(literal) = mssql_temporal_literal(data_type, value) {
                return literal;
            }
        }
    }
    sql_value(engine, value)
}

/// SQL Server error 241: `datetime` rejects more than three fractional digits,
/// and `datetime` / `datetime2` reject a time-zone offset. Shape the literal
/// to the column type instead of quoting the raw cell text.
fn mssql_temporal_literal(data_type: &str, value: &str) -> Option<String> {
    let name = data_type
        .split('(')
        .next()
        .unwrap_or(data_type)
        .trim()
        .to_ascii_lowercase();
    let scale = data_type
        .split(['(', ','])
        .nth(1)
        .and_then(|part| part.trim().trim_end_matches(')').parse::<usize>().ok());
    let text = value.trim();
    if text.is_empty() {
        return Some("NULL".into());
    }
    let literal = match name.as_str() {
        "date" => quote_n(&date_prefix(text)?),
        "time" => quote_n(&time_body(text, scale.unwrap_or(7))?),
        "smalldatetime" => quote_n(&clock_stamp(text, 0, false)?),
        "datetime" => quote_n(&clock_stamp(text, 3, false)?),
        "datetime2" => format!(
            "CONVERT(datetime2, N'{}')",
            escape_literal(&clock_stamp(text, scale.unwrap_or(7), false)?)
        ),
        "datetimeoffset" => format!(
            "CONVERT(datetimeoffset, N'{}')",
            escape_literal(&clock_stamp(text, scale.unwrap_or(7), true)?)
        ),
        _ => return None,
    };
    Some(literal)
}

fn quote_n(value: &str) -> String {
    format!("N'{}'", escape_literal(value))
}

fn escape_literal(value: &str) -> String {
    value.replace('\'', "''")
}

fn date_prefix(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    if bytes.len() < 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    if !bytes[..10].iter().enumerate().all(|(index, byte)| {
        index == 4 || index == 7 || byte.is_ascii_digit()
    }) {
        return None;
    }
    Some(value[..10].to_string())
}

fn time_body(value: &str, scale: usize) -> Option<String> {
    let (body, _) = split_offset(value.trim());
    let time = if let Some(date) = date_prefix(body) {
        body[date.len()..].trim()
    } else {
        body
    };
    if time.len() < 8 || time.as_bytes().get(2) != Some(&b':') {
        return None;
    }
    Some(limit_fraction(time, scale))
}

fn clock_stamp(value: &str, scale: usize, keep_offset: bool) -> Option<String> {
    let (body, offset) = split_offset(value.trim());
    let date = date_prefix(body)?;
    let time = body[date.len()..].trim();
    let time = if time.is_empty() {
        "00:00:00".to_string()
    } else {
        time_body(time, scale).unwrap_or_else(|| "00:00:00".into())
    };
    let mut stamp = format!("{date} {time}");
    if keep_offset {
        stamp.push(' ');
        stamp.push_str(offset.unwrap_or("+00:00"));
    }
    Some(stamp)
}

fn split_offset(value: &str) -> (&str, Option<&str>) {
    if let Some(pos) = value.rfind(['+', '-']) {
        if pos > 10 {
            let offset = value[pos..].trim();
            if offset.len() >= 3 && offset.as_bytes()[1].is_ascii_digit() {
                return (value[..pos].trim(), Some(offset));
            }
        }
    }
    (value.trim(), None)
}

fn limit_fraction(time: &str, scale: usize) -> String {
    let Some(dot) = time.find('.') else {
        return time.to_string();
    };
    if scale == 0 {
        return time[..dot].to_string();
    }
    let digits: String = time[dot + 1..]
        .chars()
        .take_while(|ch| ch.is_ascii_digit())
        .take(scale)
        .collect();
    if digits.is_empty() {
        time[..dot].to_string()
    } else {
        format!("{}.{}", &time[..dot], digits)
    }
}

fn is_hex_literal(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("0x").or_else(|| value.strip_prefix("0X")) else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_hexdigit())
}

pub fn create_table_sql(
    engine: EngineKind,
    schema: &str,
    table: &str,
    columns: &[ScriptColumn],
    primary_key: &[String],
) -> String {
    let mut lines = Vec::new();
    for column in columns {
        let mut line = format!(
            "    {} {}",
            quote_ident(engine, &column.name),
            if column.data_type.is_empty() {
                "text".into()
            } else {
                column.data_type.clone()
            }
        );
        if column.identity {
            match engine {
                EngineKind::Mssql => line.push_str(" IDENTITY(1,1)"),
                EngineKind::Postgres => line.push_str(" GENERATED BY DEFAULT AS IDENTITY"),
                EngineKind::Mysql => {}
            }
        }
        if !column.nullable {
            line.push_str(" NOT NULL");
        }
        // Identity columns reject an extra DEFAULT on SQL Server and PostgreSQL.
        if !column.identity {
            if let Some(default_sql) = column
                .default_sql
                .as_ref()
                .map(|value| value.trim())
                .filter(|value| !value.is_empty())
            {
                line.push_str(" DEFAULT ");
                line.push_str(default_sql);
            }
        }
        lines.push(line);
    }
    if !primary_key.is_empty() {
        let keys = primary_key
            .iter()
            .map(|name| quote_ident(engine, name))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!("    PRIMARY KEY ({keys})"));
    }
    format!(
        "CREATE TABLE {} (\n{}\n);",
        qualify(engine, schema, table),
        lines.join(",\n")
    )
}

pub fn insert_sql(
    engine: EngineKind,
    schema: &str,
    table: &str,
    columns: &[String],
    rows: &[Vec<Option<String>>],
    identity_insert: bool,
    types: &[String],
) -> String {
    if columns.is_empty() || rows.is_empty() {
        return String::new();
    }
    let qualified = qualify(engine, schema, table);
    let names = columns
        .iter()
        .map(|name| quote_ident(engine, name))
        .collect::<Vec<_>>()
        .join(", ");
    let mut sql = String::new();
    if identity_insert && engine == EngineKind::Mssql {
        sql.push_str(&format!("SET IDENTITY_INSERT {qualified} ON;\n"));
    }
    for chunk in rows.chunks(40) {
        sql.push_str(&format!("INSERT INTO {qualified} ({names})\nVALUES\n"));
        for (index, row) in chunk.iter().enumerate() {
            let values = columns
                .iter()
                .enumerate()
                .map(|(column_index, _)| {
                    sql_cell(
                        engine,
                        row.get(column_index).and_then(|value| value.as_deref()),
                        types.get(column_index).map(|data_type| data_type.as_str()),
                    )
                })
                .collect::<Vec<_>>()
                .join(", ");
            sql.push_str("    (");
            sql.push_str(&values);
            sql.push(')');
            if index + 1 == chunk.len() {
                sql.push_str(";\n");
            } else {
                sql.push_str(",\n");
            }
        }
    }
    if identity_insert && engine == EngineKind::Mssql {
        sql.push_str(&format!("SET IDENTITY_INSERT {qualified} OFF;\n"));
    }
    sql
}

pub fn full_backup_sql(database: &str, path: &str) -> Result<String, String> {
    let database = database.trim();
    let path = path.trim();
    if database.is_empty() {
        return Err("Choose a database first.".into());
    }
    if !path.to_ascii_lowercase().ends_with(".bak") || path.contains('\0') {
        return Err("Enter a SQL Server backup file path ending in .bak.".into());
    }
    Ok(format!(
        "BACKUP DATABASE {} TO DISK = N'{}' WITH COPY_ONLY, NOINIT, CHECKSUM, STATS = 10;",
        quote_mssql(database),
        path.replace('\'', "''")
    ))
}

pub fn script_header(database: &str, include_data: bool) -> String {
    let kind = if include_data { "backup" } else { "script" };
    format!(
        "-- DB Manager {kind} of {database}\n-- Row data is limited to {SCRIPT_ROW_LIMIT} rows per table.\n\n"
    )
}

pub fn create_database_sql(engine: EngineKind, database: &str) -> Option<String> {
    let database = database.trim();
    if database.is_empty() {
        return None;
    }
    match engine {
        EngineKind::Postgres => {
            // PostgreSQL cannot CREATE DATABASE inside a DO block; emit CREATE for empty servers.
            Some(format!(
                "-- Run while connected to postgres/template1 if the database is missing.\nCREATE DATABASE {};\n",
                quote_pg(database)
            ))
        }
        EngineKind::Mysql => Some(format!(
            "CREATE DATABASE IF NOT EXISTS {};\nUSE {};\n",
            quote_mysql(database),
            quote_mysql(database)
        )),
        EngineKind::Mssql => {
            let quoted = quote_mssql(database);
            Some(format!(
                "IF DB_ID(N'{}') IS NULL\n    CREATE DATABASE {quoted};\nGO\nUSE {quoted};\nGO\n",
                database.replace('\'', "''")
            ))
        }
    }
}

#[derive(Debug, Clone)]
pub struct ForeignKey {
    pub name: String,
    pub schema: String,
    pub table: String,
    pub columns: Vec<String>,
    pub ref_schema: String,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    pub on_delete: String,
    pub on_update: String,
}

pub fn add_foreign_key_sql(engine: EngineKind, key: &ForeignKey) -> String {
    let columns = key
        .columns
        .iter()
        .map(|name| quote_ident(engine, name))
        .collect::<Vec<_>>()
        .join(", ");
    let refs = key
        .ref_columns
        .iter()
        .map(|name| quote_ident(engine, name))
        .collect::<Vec<_>>()
        .join(", ");
    let mut sql = format!(
        "ALTER TABLE {} ADD CONSTRAINT {} FOREIGN KEY ({columns}) REFERENCES {} ({refs})",
        qualify(engine, &key.schema, &key.table),
        quote_ident(engine, &key.name),
        qualify(engine, &key.ref_schema, &key.ref_table),
    );
    if let Some(action) = foreign_key_action(&key.on_delete) {
        sql.push_str(" ON DELETE ");
        sql.push_str(action);
    }
    if let Some(action) = foreign_key_action(&key.on_update) {
        sql.push_str(" ON UPDATE ");
        sql.push_str(action);
    }
    sql.push(';');
    if engine == EngineKind::Mssql {
        sql.push_str("\nGO");
    }
    sql
}

fn foreign_key_action(action: &str) -> Option<&'static str> {
    let normalized = action.trim().to_ascii_uppercase().replace(' ', "_");
    match normalized.as_str() {
        "CASCADE" => Some("CASCADE"),
        "SET_NULL" => Some("SET NULL"),
        "SET_DEFAULT" => Some("SET DEFAULT"),
        _ => None,
    }
}

pub fn can_insert_column(engine: EngineKind, column: &ScriptColumn) -> bool {
    if engine != EngineKind::Mssql {
        return true;
    }
    let data_type = column.data_type.to_ascii_lowercase();
    data_type != "timestamp" && data_type != "rowversion"
}

pub fn order_by_name(mut objects: Vec<crate::model::DbObject>) -> Vec<crate::model::DbObject> {
    objects.sort_by(|left, right| object_key(left).cmp(&object_key(right)));
    objects
}

/// `edges` are `(schema, name, depends_on_schema, depends_on_name)`.
/// Dependencies are emitted first. A cycle keeps the remaining objects in name order.
pub fn order_dependents(
    objects: Vec<crate::model::DbObject>,
    edges: &[(String, String, String, String)],
) -> Vec<crate::model::DbObject> {
    use std::collections::{HashMap, HashSet};

    let mut remaining: HashMap<String, crate::model::DbObject> = objects
        .into_iter()
        .map(|object| (object_key(&object), object))
        .collect();
    let known: HashSet<String> = remaining.keys().cloned().collect();
    let mut unmet: HashMap<String, HashSet<String>> = HashMap::new();
    let mut dependents: HashMap<String, Vec<String>> = HashMap::new();
    for (schema, name, dependency_schema, dependency_name) in edges {
        let object = pair_key(schema, name);
        let dependency = pair_key(dependency_schema, dependency_name);
        if object == dependency || !known.contains(&object) || !known.contains(&dependency) {
            continue;
        }
        unmet.entry(object.clone()).or_default().insert(dependency.clone());
        dependents.entry(dependency).or_default().push(object);
    }
    let mut ready: Vec<String> = remaining
        .keys()
        .filter(|key| unmet.get(*key).map(|deps| deps.is_empty()).unwrap_or(true))
        .cloned()
        .collect();
    ready.sort();
    let mut ordered = Vec::new();
    while !ready.is_empty() {
        let item = ready.remove(0);
        if let Some(object) = remaining.remove(&item) {
            ordered.push(object);
        }
        for dependent in dependents.get(&item).into_iter().flatten() {
            let Some(deps) = unmet.get_mut(dependent) else {
                continue;
            };
            deps.remove(&item);
            if deps.is_empty() && remaining.contains_key(dependent) && !ready.contains(dependent) {
                ready.push(dependent.clone());
                ready.sort();
            }
        }
    }
    let mut leftover: Vec<_> = remaining.into_values().collect();
    leftover.sort_by(|left, right| object_key(left).cmp(&object_key(right)));
    ordered.extend(leftover);
    ordered
}

fn object_key(object: &crate::model::DbObject) -> String {
    pair_key(&object.schema, &object.name)
}

fn pair_key(schema: &str, name: &str) -> String {
    format!("{}.{}", schema.to_ascii_lowercase(), name.to_ascii_lowercase())
}

pub fn create_schema_sql(engine: EngineKind, schema: &str) -> Option<String> {
    let schema = schema.trim();
    if schema.is_empty() {
        return None;
    }
    match engine {
        EngineKind::Mysql => None,
        EngineKind::Postgres => {
            if schema.eq_ignore_ascii_case("public") {
                return None;
            }
            Some(format!(
                "CREATE SCHEMA IF NOT EXISTS {};\n",
                quote_pg(schema)
            ))
        }
        EngineKind::Mssql => {
            if schema.eq_ignore_ascii_case("dbo")
                || schema.eq_ignore_ascii_case("guest")
                || schema.eq_ignore_ascii_case("sys")
                || schema.eq_ignore_ascii_case("INFORMATION_SCHEMA")
            {
                return None;
            }
            let quoted = quote_mssql(schema);
            let literal = schema.replace('\'', "''");
            Some(format!(
                "IF NOT EXISTS (SELECT 1 FROM sys.schemas WHERE name = N'{literal}')\n    EXEC(N'CREATE SCHEMA {quoted}');\nGO\n"
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_backup_quotes_names_and_preserves_existing_backup_sets() {
        let sql = full_backup_sql("a]b", "/backups/it's.BAK").unwrap();
        assert!(sql.contains("BACKUP DATABASE [a]]b]"));
        assert!(sql.contains("N'/backups/it''s.BAK'"));
        assert!(sql.contains("COPY_ONLY, NOINIT, CHECKSUM"));
        assert!(full_backup_sql("", "/tmp/db.bak").is_err());
        assert!(full_backup_sql("db", "/tmp/db.sql").is_err());
    }

    #[test]
    fn quotes_text_and_nulls() {
        assert_eq!(sql_value(EngineKind::Postgres, None), "NULL");
        assert_eq!(sql_value(EngineKind::Postgres, Some("a'b")), "'a''b'");
        assert_eq!(sql_value(EngineKind::Mssql, Some("a'b")), "N'a''b'");
        assert_eq!(sql_value(EngineKind::Mysql, Some("a\\b")), "'a\\\\b'");
        assert_eq!(sql_value(EngineKind::Mssql, Some("0x0A0B")), "0x0A0B");
        assert_eq!(sql_value(EngineKind::Postgres, Some("0x0A0B")), "'0x0A0B'");
    }

    #[test]
    fn identity_columns_do_not_repeat_the_default() {
        let columns = vec![ScriptColumn {
            name: "id".into(),
            data_type: "int".into(),
            nullable: false,
            default_sql: Some("((0))".into()),
            identity: true,
        }];
        let sql = create_table_sql(EngineKind::Mssql, "dbo", "quiz", &columns, &["id".into()]);
        assert!(sql.contains("IDENTITY(1,1)"));
        assert!(!sql.contains("DEFAULT"));
    }

    #[test]
    fn foreign_key_follows_both_tables_and_skips_no_action() {
        let sql = add_foreign_key_sql(
            EngineKind::Mssql,
            &ForeignKey {
                name: "FK_answer_question".into(),
                schema: "exam".into(),
                table: "Answer".into(),
                columns: vec!["QuestionId".into()],
                ref_schema: "exam".into(),
                ref_table: "Question".into(),
                ref_columns: vec!["Id".into()],
                on_delete: "CASCADE".into(),
                on_update: "NO_ACTION".into(),
            },
        );
        assert!(sql.contains("ALTER TABLE [exam].[Answer] ADD CONSTRAINT [FK_answer_question]"));
        assert!(sql.contains("REFERENCES [exam].[Question] ([Id])"));
        assert!(sql.contains("ON DELETE CASCADE"));
        assert!(!sql.contains("ON UPDATE"));
        assert!(sql.contains("\nGO"));
    }

    #[test]
    fn dependents_are_scripted_after_the_tables_they_reference() {
        let objects = vec![
            crate::model::DbObject::plain("exam", "Answer", "table"),
            crate::model::DbObject::plain("exam", "Question", "table"),
        ];
        let ordered = order_dependents(
            objects,
            &[("exam".into(), "Answer".into(), "exam".into(), "Question".into())],
        );
        assert_eq!(ordered[0].name, "Question");
        assert_eq!(ordered[1].name, "Answer");
    }

    #[test]
    fn builds_create_and_insert() {
        let columns = vec![ScriptColumn {
            name: "id".into(),
            data_type: "integer".into(),
            nullable: false,
            default_sql: None,
            identity: false,
        }];
        let create = create_table_sql(
            EngineKind::Postgres,
            "public",
            "orders",
            &columns,
            &["id".into()],
        );
        assert!(create.contains("CREATE TABLE \"public\".\"orders\""));
        assert!(create.contains("PRIMARY KEY (\"id\")"));
        let insert = insert_sql(
            EngineKind::Postgres,
            "public",
            "orders",
            &["id".into()],
            &[vec![Some("1".into())]],
            false,
            &[],
        );
        assert!(insert.starts_with("INSERT INTO \"public\".\"orders\" (\"id\")"));
        assert!(insert.contains("('1')"));
    }

    #[test]
    fn sql_server_dates_match_the_column_type() {
        let rows = [vec![
            Some("2026-08-08 10:03:45.0166666".into()),
            Some("2024-01-15 10:30:00.1234567 +00:00".into()),
            Some("2024-01-15 10:30:00.1234567 +03:30".into()),
            Some("2024-01-15".into()),
        ]];
        let sql = insert_sql(
            EngineKind::Mssql,
            "exam",
            "Quiz",
            &["Created".into(), "When".into(), "At".into(), "Day".into()],
            &rows,
            false,
            &[
                "datetime".into(),
                "datetime2(7)".into(),
                "datetimeoffset(7)".into(),
                "date".into(),
            ],
        );
        assert!(sql.contains("N'2026-08-08 10:03:45.016'"));
        assert!(!sql.contains("0166666"));
        assert!(sql.contains("CONVERT(datetime2, N'2024-01-15 10:30:00.1234567')"));
        assert!(sql.contains("CONVERT(datetimeoffset, N'2024-01-15 10:30:00.1234567 +03:30')"));
        assert!(sql.contains("N'2024-01-15'"));
        assert!(!sql.contains("N'2024-01-15 10:30:00.1234567 +00:00'"));
    }
}
