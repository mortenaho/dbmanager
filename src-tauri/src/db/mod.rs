pub(crate) mod backup;
pub(crate) mod guard;
mod mssql;
mod mysql;
mod postgres;
mod script;

use std::collections::HashMap;

use crate::model::{
    ColumnInfo, ColumnRef, Credentials, DbObject, EngineKind, QueryResponse, ResultSet,
    ScriptResult, protected_database, quote_mssql, quote_mysql, quote_pg, require_ident,
};

pub enum EngineConn {
    Postgres(HashMap<String, tokio_postgres::Client>),
    Mysql(mysql_async::Conn),
    Mssql(mssql::MssqlClient),
    Closed,
}

pub enum Outcome {
    Done {
        response: QueryResponse,
        drop_connection: bool,
    },
    Failed {
        message: String,
        drop_connection: bool,
    },
}

#[derive(Clone)]
pub enum QueryCancel {
    Postgres {
        token: tokio_postgres::CancelToken,
        ssl: bool,
        trust_cert: bool,
    },
    Mysql {
        thread_id: u32,
    },
    Mssql {
        spid: i16,
    },
}

pub async fn capture_cancel(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
) -> Result<QueryCancel, String> {
    ensure_open(conn, creds).await?;
    if let EngineConn::Postgres(clients) = conn {
        postgres::ensure(clients, creds, postgres_db(creds, database)).await?;
    }
    capture_pinned_cancel(conn, creds, database).await
}

pub async fn capture_pinned_cancel(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
) -> Result<QueryCancel, String> {
    match conn {
        EngineConn::Postgres(clients) => {
            let client = clients.get(postgres_db(creds, database)).filter(|c| !c.is_closed())
                .ok_or("Transaction connection lost.")?;
            Ok(QueryCancel::Postgres {
                token: client.cancel_token(),
                ssl: creds.ssl,
                trust_cert: creds.trust_cert,
            })
        }
        EngineConn::Mysql(inner) => Ok(QueryCancel::Mysql {
            thread_id: inner.id(),
        }),
        EngineConn::Mssql(client) => Ok(QueryCancel::Mssql {
            spid: mssql::session_id(client).await?,
        }),
        EngineConn::Closed => Err("Connection is closed.".into()),
    }
}

pub async fn cancel_query(cancel: QueryCancel, creds: &Credentials) -> Result<(), String> {
    match cancel {
        QueryCancel::Postgres {
            token,
            ssl,
            trust_cert,
        } => postgres::cancel_query(&token, ssl, trust_cert).await,
        QueryCancel::Mysql { thread_id } => mysql::kill_query(creds, thread_id).await,
        QueryCancel::Mssql { spid } => mssql::kill_session(creds, spid).await,
    }
}

pub async fn open(creds: &Credentials) -> Result<EngineConn, String> {
    match creds.engine {
        EngineKind::Postgres => {
            let database = postgres_db(creds, &creds.database);
            let client = postgres::connect(creds, database).await?;
            let mut clients = HashMap::new();
            clients.insert(database.to_string(), client);
            Ok(EngineConn::Postgres(clients))
        }
        EngineKind::Mysql => Ok(EngineConn::Mysql(
            mysql::connect(creds, &creds.database).await?,
        )),
        EngineKind::Mssql => Ok(EngineConn::Mssql(
            mssql::connect(creds, &creds.database).await?,
        )),
    }
}

pub async fn list_databases(
    conn: &mut EngineConn,
    creds: &Credentials,
) -> Result<Vec<String>, String> {
    for attempt in 0..2 {
        ensure_open(conn, creds).await?;
        let result = match conn {
            EngineConn::Postgres(clients) => {
                let database = postgres_db(creds, &creds.database);
                let client = postgres::ensure(clients, creds, database).await?;
                postgres::list_databases(client).await
            }
            EngineConn::Mysql(inner) => mysql::list_databases(inner).await,
            EngineConn::Mssql(client) => mssql::list_databases(client).await,
            EngineConn::Closed => Err("Connection is closed.".into()),
        };
        match result {
            Ok(value) => return Ok(value),
            Err(error) if attempt == 0 && mark_for_reconnect(conn, &error) => continue,
            Err(error) => return Err(error),
        }
    }
    Err("Connection is closed.".into())
}

pub async fn list_objects(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
) -> Result<Vec<DbObject>, String> {
    if database.is_empty() {
        return Err("Choose a database first.".into());
    }
    for attempt in 0..2 {
        ensure_open(conn, creds).await?;
        let result = match conn {
            EngineConn::Postgres(clients) => {
                let client = postgres::ensure(clients, creds, database).await?;
                postgres::list_objects(client).await
            }
            EngineConn::Mysql(inner) => mysql::list_objects(inner, database).await,
            EngineConn::Mssql(client) => mssql::list_objects(client, database).await,
            EngineConn::Closed => Err("Connection is closed.".into()),
        };
        match result {
            Ok(value) => return Ok(value),
            Err(error) if attempt == 0 && mark_for_reconnect(conn, &error) => continue,
            Err(error) => return Err(error),
        }
    }
    Err("Connection is closed.".into())
}

pub async fn list_columns(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnInfo>, String> {
    if database.is_empty() {
        return Err("Choose a database first.".into());
    }
    for attempt in 0..2 {
        ensure_open(conn, creds).await?;
        let result = match conn {
            EngineConn::Postgres(clients) => {
                let client = postgres::ensure(clients, creds, database).await?;
                postgres::list_columns(client, schema, table).await
            }
            EngineConn::Mysql(inner) => mysql::list_columns(inner, database, table).await,
            EngineConn::Mssql(client) => mssql::list_columns(client, database, schema, table).await,
            EngineConn::Closed => Err("Connection is closed.".into()),
        };
        match result {
            Ok(value) => return Ok(value),
            Err(error) if attempt == 0 && mark_for_reconnect(conn, &error) => continue,
            Err(error) => return Err(error),
        }
    }
    Err("Connection is closed.".into())
}

pub async fn list_all_columns(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
) -> Result<Vec<ColumnRef>, String> {
    if database.is_empty() {
        return Err("Choose a database first.".into());
    }
    for attempt in 0..2 {
        ensure_open(conn, creds).await?;
        let result = match conn {
            EngineConn::Postgres(clients) => {
                let client = postgres::ensure(clients, creds, database).await?;
                postgres::list_all_columns(client).await
            }
            EngineConn::Mysql(inner) => mysql::list_all_columns(inner, database).await,
            EngineConn::Mssql(client) => mssql::list_all_columns(client, database).await,
            EngineConn::Closed => Err("Connection is closed.".into()),
        };
        match result {
            Ok(value) => return Ok(value),
            Err(error) if attempt == 0 && mark_for_reconnect(conn, &error) => continue,
            Err(error) => return Err(error),
        }
    }
    Err("Connection is closed.".into())
}

pub async fn create_database(
    conn: &mut EngineConn,
    creds: &Credentials,
    name: &str,
    collation: Option<&str>,
) -> Result<Vec<String>, String> {
    let name = require_ident(name, "Database")?;
    let collation = collation.map(str::trim).filter(|value| !value.is_empty());
    if let Some(value) = collation {
        if !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            return Err("Invalid collation or encoding name.".into());
        }
    }
    ensure_open(conn, creds).await?;
    match conn {
        EngineConn::Postgres(clients) => {
            let admin = "postgres";
            let client = match postgres::ensure(clients, creds, admin).await {
                Ok(client) => client,
                Err(error) => postgres::ensure(clients, creds, "template1")
                    .await
                    .map_err(|_| error)?,
            };
            postgres::create_database(client, &name, collation).await?;
        }
        EngineConn::Mysql(conn) => mysql::create_database(conn, &name, collation).await?,
        EngineConn::Mssql(client) => {
            mssql::use_database(client, "master").await?;
            mssql::create_database(client, &name, collation).await?;
        }
        EngineConn::Closed => return Err("Connection is closed.".into()),
    }
    list_databases(conn, creds).await
}

pub async fn rename_object(
    conn: &mut EngineConn,
    creds: &Credentials,
    kind: &str,
    database: &str,
    schema: &str,
    name: &str,
    new_name: &str,
) -> Result<String, String> {
    let new_name = require_ident(new_name, "New name")?;
    ensure_open(conn, creds).await?;
    match kind {
        "database" => {
            let database = require_ident(database, "Database")?;
            if protected_database(creds.engine, &database) {
                return Err(format!(
                    "`{database}` is a system database and cannot be renamed."
                ));
            }
            if database.eq_ignore_ascii_case(&new_name) {
                return Err("Choose a different name.".into());
            }
            rename_database(conn, creds, &database, &new_name).await
        }
        "table" | "procedure" => {
            if database.is_empty() {
                return Err("Choose a database first.".into());
            }
            let name = require_ident(name, "Object")?;
            if name.eq_ignore_ascii_case(&new_name) {
                return Err("Choose a different name.".into());
            }
            let schema = if schema.trim().is_empty() {
                match creds.engine {
                    EngineKind::Postgres => "public",
                    EngineKind::Mssql => "dbo",
                    EngineKind::Mysql => database,
                }
            } else {
                schema.trim()
            };
            match (kind, &mut *conn) {
                ("procedure", EngineConn::Postgres(clients)) => {
                    let client = postgres::ensure(clients, creds, database).await?;
                    // Without a signature PostgreSQL rejects ambiguous overloads.
                    let sql = format!(
                        "ALTER PROCEDURE {}.{} RENAME TO {}",
                        quote_pg(schema), quote_pg(&name), quote_pg(&new_name)
                    );
                    client.batch_execute(&sql).await.map_err(|e| e.to_string())?;
                }
                ("procedure", EngineConn::Mysql(_)) => {
                    return Err("MySQL cannot rename a stored procedure directly.".into());
                }
                _ => rename_table(conn, creds, database, schema, &name, &new_name).await?,
            }
            Ok("Object renamed.".into())
        }
        _ => Err("Choose a database, table or procedure.".into()),
    }
}

async fn rename_database(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    new_name: &str,
) -> Result<String, String> {
    match conn {
        EngineConn::Postgres(clients) => {
            clients.remove(database);
            let admin = if database.eq_ignore_ascii_case("postgres") {
                "template1"
            } else {
                "postgres"
            };
            let client = match postgres::ensure(clients, creds, admin).await {
                Ok(client) => client,
                Err(error) if admin != "template1" => postgres::ensure(clients, creds, "template1")
                    .await
                    .map_err(|_| error)?,
                Err(error) => return Err(error),
            };
            postgres::rename_database(client, database, new_name).await?;
            Ok("Database renamed.".into())
        }
        EngineConn::Mysql(conn) => mysql::rename_database(conn, database, new_name).await,
        EngineConn::Mssql(client) => {
            mssql::use_database(client, "master").await?;
            mssql::rename_database(client, database, new_name).await?;
            Ok("Database renamed.".into())
        }
        EngineConn::Closed => Err("Connection is closed.".into()),
    }
}

async fn rename_table(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    schema: &str,
    name: &str,
    new_name: &str,
) -> Result<(), String> {
    match conn {
        EngineConn::Postgres(clients) => {
            let client = postgres::ensure(clients, creds, database).await?;
            postgres::rename_relation(client, schema, name, new_name).await
        }
        EngineConn::Mysql(conn) => mysql::rename_table(conn, database, name, new_name).await,
        EngineConn::Mssql(client) => {
            mssql::use_database(client, database).await?;
            mssql::rename_relation(client, schema, name, new_name).await
        }
        EngineConn::Closed => Err("Connection is closed.".into()),
    }
}

pub async fn script_routine(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    schema: &str,
    name: &str,
    kind: &str,
    specific: Option<&str>,
) -> Result<String, String> {
    if database.is_empty() {
        return Err("Choose a database first.".into());
    }
    let name = require_ident(name, "Routine")?;
    ensure_open(conn, creds).await?;
    let schema = if schema.trim().is_empty() {
        match creds.engine {
            EngineKind::Postgres => "public".to_string(),
            EngineKind::Mssql => "dbo".to_string(),
            EngineKind::Mysql => database.to_string(),
        }
    } else {
        schema.trim().to_string()
    };
    match conn {
        EngineConn::Postgres(clients) => {
            let client = postgres::ensure(clients, creds, database).await?;
            postgres::script_routine(client, &schema, &name, kind, specific).await
        }
        EngineConn::Mysql(conn) => mysql::script_routine(conn, database, &name, kind).await,
        EngineConn::Mssql(client) => mssql::script_routine(client, database, &schema, &name).await,
        EngineConn::Closed => Err("Connection is closed.".into()),
    }
}

#[derive(Debug, Clone)]
pub struct ScriptOptions {
    pub include_create: bool,
    pub include_data: bool,
    pub include_database: bool,
    pub include_schemas: bool,
    pub include_dependencies: bool,
    pub include_foreign_keys: bool,
    pub drop_mode: String,
    pub extras: Vec<String>,
    pub include_tables: bool,
    pub include_views: bool,
    pub include_procedures: bool,
    pub include_functions: bool,
    pub selected: Option<Vec<(String, String, String)>>,
}

impl ScriptOptions {
    pub fn basic(include_create: bool, include_data: bool) -> Self {
        Self {
            include_create,
            include_data,
            include_database: include_create,
            include_schemas: include_create,
            include_dependencies: false,
            include_foreign_keys: true,
            drop_mode: String::new(),
            extras: Vec::new(),
            include_tables: true,
            include_views: include_create,
            include_procedures: include_create,
            include_functions: include_create,
            selected: None,
        }
    }

    fn allows_kind(&self, kind: &str) -> bool {
        match kind {
            "table" => self.include_tables,
            "view" => self.include_views,
            "procedure" => self.include_procedures,
            "function" => self.include_functions,
            _ => false,
        }
    }

    fn allows_object(&self, object: &DbObject) -> bool {
        if !self.allows_kind(object.kind.as_str()) {
            return false;
        }
        let Some(selected) = &self.selected else {
            return true;
        };
        if selected.is_empty() {
            return false;
        }
        selected.iter().any(|(schema, name, kind)| {
            schema.eq_ignore_ascii_case(&object.schema)
                && name.eq_ignore_ascii_case(&object.name)
                && (kind.is_empty() || kind.eq_ignore_ascii_case(&object.kind))
        })
    }
}

pub async fn full_backup(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    path: &str,
) -> Result<(), String> {
    if creds.engine != EngineKind::Mssql {
        return Err("Full .bak backups are supported only for SQL Server.".into());
    }
    let sql = script::full_backup_sql(database, path)?;
    ensure_open(conn, creds).await?;
    match conn {
        EngineConn::Mssql(client) => mssql::full_backup(client, &sql).await,
        _ => Err("SQL Server connection is not available.".into()),
    }
}

pub async fn generate_script(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    schema: &str,
    name: &str,
    kind: &str,
    options: ScriptOptions,
) -> Result<ScriptResult, String> {
    if database.is_empty() {
        return Err("Choose a database first.".into());
    }
    if !options.include_create
        && !options.include_data
        && !options.include_schemas
        && !options.include_database
    {
        return Err("Choose what to include in the script.".into());
    }
    ensure_open(conn, creds).await?;
    match conn {
        EngineConn::Mysql(conn) => mysql::use_database(conn, database).await?,
        EngineConn::Mssql(client) => mssql::use_database(client, database).await?,
        EngineConn::Postgres(_) | EngineConn::Closed => {}
    }
    if matches!(conn, EngineConn::Closed) {
        return Err("Connection is closed.".into());
    }

    let mut sql = script::script_header(database, options.include_data);
    if creds.engine == EngineKind::Mssql {
        // Routines and indexed views fail when these session settings are off.
        sql.push_str("SET ANSI_NULLS ON;\nGO\nSET QUOTED_IDENTIFIER ON;\nGO\n");
    }
    let mut warnings = Vec::new();
    if kind == "database" {
        if options.include_database {
            if let Some(statement) = script::create_database_sql(creds.engine, database) {
                sql.push_str(&statement);
                sql.push('\n');
            }
        }
        let objects = list_objects(conn, creds, database).await?;
        let mut selected: Vec<DbObject> = objects.iter()
            .filter(|object| options.allows_object(object)).cloned().collect();
        if matches!(options.drop_mode.as_str(), "alter" | "upsert") {
            let EngineConn::Mssql(client) = conn else { return Err("SQL Server modules only.".into()); };
            if selected.is_empty() || selected.iter().any(|o| !matches!(o.kind.as_str(), "view" | "function" | "procedure"))
                || options.include_database || options.include_data || options.include_schemas {
                return Err("Choose only SQL Server views, functions or procedures.".into());
            }
            let upsert = options.drop_mode == "upsert";
            if upsert { mssql::check_upsert(client).await?; }
            for object in selected {
                let body = mssql::script_routine(client, database, &object.schema, &object.name).await?;
                sql.push_str(&mssql::module_definition(&body, upsert)?);
                sql.push_str("\nGO\n");
            }
            return Ok(ScriptResult { sql, warnings });
        }
        if !matches!(options.drop_mode.as_str(), "" | "drop" | "recreate") {
            return Err("Unsupported script operation.".into());
        }
        let dropping = !options.drop_mode.is_empty();
        if dropping && (options.include_dependencies || options.include_database || options.include_schemas
            || options.selected.as_ref().map_or(true, Vec::is_empty)
            || selected.iter().any(|o| !matches!(o.kind.as_str(), "table" | "view"))) {
            return Err("DROP requires explicit tables or views without automatic additions.".into());
        }
        if dropping && options.selected.as_ref().map(Vec::len) != Some(selected.len()) {
            return Err("Object selection changed. Reload the wizard before generating DROP.".into());
        }
        let mut foreign_keys = Vec::new();
        let mut edges = Vec::new();
        if selected.iter().any(|o| o.kind == "table") {
            let dependencies = match conn {
                EngineConn::Mssql(client) => mssql::foreign_keys(client, database).await,
                EngineConn::Postgres(clients) => {
                    let client = postgres::ensure(clients, creds, database).await?;
                    postgres::foreign_keys(client).await
                }
                EngineConn::Mysql(client) => {
                    match mysql::table_dependencies(client, database).await {
                        Ok(found) => edges = found,
                        Err(err) if dropping || options.include_dependencies => return Err(err),
                        Err(err) => warnings.push(format!("Table order unavailable: {err}")),
                    }
                    Ok(Vec::new())
                }
                EngineConn::Closed => return Err("Connection is closed.".into()),
            };
            match dependencies {
                Ok(keys) => {
                    edges.extend(keys.iter().map(|k| (
                        k.schema.clone(), k.table.clone(), k.ref_schema.clone(), k.ref_table.clone(),
                    )));
                    foreign_keys = keys;
                }
                Err(err) if dropping || options.include_dependencies => return Err(err),
                Err(err) => warnings.push(format!("Table order unavailable: {err}")),
            }
        }
        if options.include_dependencies {
            loop {
                let before = selected.len();
                for (schema, name, parent_schema, parent_name) in &edges {
                    let has = |s: &str, n: &str| selected.iter().any(|o| o.kind == "table" && o.schema == s && o.name == n);
                    if !has(schema, name) || has(parent_schema, parent_name) { continue; }
                    if let Some(parent) = objects.iter().find(|o| o.kind == "table" && &o.schema == parent_schema && &o.name == parent_name) {
                        selected.push(parent.clone());
                        warnings.push(format!("Added dependency: {parent_schema}.{parent_name}"));
                    } else {
                        return Err(format!("Missing dependency: {parent_schema}.{parent_name}"));
                    }
                }
                if selected.len() == before { break; }
            }
        }
        if options.include_schemas {
            let mut schemas = selected
                .iter()
                .map(|object| object.schema.clone())
                .collect::<Vec<_>>();
            schemas.sort();
            schemas.dedup();
            for schema_name in schemas {
                if let Some(statement) = script::create_schema_sql(creds.engine, &schema_name) {
                    sql.push_str(&statement);
                    sql.push('\n');
                }
            }
        }
        let mut tables = Vec::new();
        let mut views = Vec::new();
        let mut routines = Vec::new();
        for object in selected {
            match object.kind.as_str() {
                "table" => tables.push(object),
                "view" => views.push(object),
                "procedure" | "function" => routines.push(object),
                _ => {}
            }
        }
        tables = script::order_by_name(tables);
        if !edges.is_empty() { tables = script::order_dependents(tables, &edges); }
        views = script::order_by_name(views);
        if creds.engine == EngineKind::Mssql {
            if let EngineConn::Mssql(client) = conn {
                if let Ok(edges) = mssql::view_dependencies(client, database).await {
                    views = script::order_dependents(views, &edges);
                }
            }
        }
        routines.sort_by(|left, right| {
            routine_rank(&left.kind)
                .cmp(&routine_rank(&right.kind))
                .then_with(|| left.schema.to_ascii_lowercase().cmp(&right.schema.to_ascii_lowercase()))
                .then_with(|| left.name.to_ascii_lowercase().cmp(&right.name.to_ascii_lowercase()))
        });

        if dropping {
            warnings.push("Destructive SQL: review dependencies and back up the target before execution.".into());
            for object in views.iter().rev().chain(tables.iter().rev()) {
                let kind = if object.kind == "view" { "VIEW" } else { "TABLE" };
                let target = script::qualify(creds.engine, &object.schema, &object.name);
                sql.push_str(&format!("DROP {kind} {target};\n"));
                if creds.engine == EngineKind::Mssql { sql.push_str("GO\n"); }
            }
            if options.drop_mode == "drop" { return Ok(ScriptResult { sql, warnings }); }
        }
        let mut bundles = Vec::new();
        for object in &tables {
            match script_table_bundle(
                conn,
                creds,
                database,
                object,
                options.include_create,
                options.include_data,
            )
            .await
            {
                Ok(bundle) => bundles.push(bundle),
                Err(error) => {
                    warnings.push(format!("{}.{}: {error}", object.schema, object.name));
                    sql.push_str(&format!(
                        "-- skipped {}.{}: {error}\n\n",
                        object.schema, object.name
                    ));
                }
            }
        }
        if dropping && bundles.len() != tables.len() {
            return Err(format!("Incomplete table definitions; DROP AND CREATE cancelled: {}", warnings.join("; ")));
        }
        // Create every table before inserting rows or adding foreign keys,
        // so a child table never runs before the table it references.
        for bundle in &bundles {
            sql.push_str(&bundle.create);
        }
        for bundle in &bundles {
            sql.push_str(&bundle.insert);
            warnings.extend(bundle.warnings.clone());
        }
        if options.include_create {
            if !options.extras.is_empty() {
                let EngineConn::Mssql(client) = conn else { return Err("Optional metadata requires SQL Server.".into()); };
                for object in tables.iter().chain(views.iter()).chain(routines.iter()) {
                    if object.kind == "table" && options.extras.iter().any(|x| x == "Indexes") {
                        sql.push_str(&mssql::script_metadata(client, &object.schema, &object.name, "Indexes").await?);
                    }
                }
            }
            if options.include_foreign_keys {
                sql.push_str(&foreign_key_sql(creds.engine, &tables, foreign_keys));
            }
            for object in views.iter().chain(routines.iter()) {
                match script_object(conn, creds, database, object, true, false).await {
                    Ok((chunk, notes)) => {
                        sql.push_str(&chunk);
                        warnings.extend(notes);
                    }
                    Err(error) => {
                        if dropping { return Err(format!("Cannot recreate {}.{}: {error}", object.schema, object.name)); }
                        warnings.push(format!("{}.{}: {error}", object.schema, object.name));
                        sql.push_str(&format!(
                            "-- skipped {}.{}: {error}\n\n",
                            object.schema, object.name
                        ));
                    }
                }
            }
            if let EngineConn::Mssql(client) = conn {
                for section in ["Permissions", "Extended Properties"] {
                    if !options.extras.iter().any(|x| x == section) { continue; }
                    for object in tables.iter().chain(views.iter()).chain(routines.iter()) {
                        sql.push_str(&mssql::script_metadata(client, &object.schema, &object.name, section).await?);
                    }
                }
            }
        }
    } else {
        let schema = if schema.trim().is_empty() {
            match creds.engine {
                EngineKind::Postgres => "public".to_string(),
                EngineKind::Mssql => "dbo".to_string(),
                EngineKind::Mysql => database.to_string(),
            }
        } else {
            schema.trim().to_string()
        };
        let name = require_ident(name, "Object")?;
        let object = crate::model::DbObject::plain(schema.clone(), name, kind);
        if options.include_schemas {
            if let Some(statement) = script::create_schema_sql(creds.engine, &schema) {
                sql.push_str(&statement);
                sql.push('\n');
            }
        }
        let (chunk, notes) = script_object(
            conn,
            creds,
            database,
            &object,
            options.include_create,
            options.include_data,
        )
        .await?;
        sql.push_str(&chunk);
        warnings.extend(notes);
    }
    let trimmed = sql
        .lines()
        .filter(|line| !line.starts_with("-- DB Manager") && !line.starts_with("-- Row data"))
        .collect::<Vec<_>>()
        .join("\n");
    if trimmed.trim().is_empty() {
        return Err("Nothing was scripted for the selected options.".into());
    }
    Ok(ScriptResult { sql, warnings })
}

async fn script_object(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    object: &DbObject,
    include_create: bool,
    include_data: bool,
) -> Result<(String, Vec<String>), String> {
    let mut sql = String::new();
    let mut warnings = Vec::new();
    match object.kind.as_str() {
        "table" => {
            let bundle = script_table_bundle(
                conn,
                creds,
                database,
                object,
                include_create,
                include_data,
            )
            .await?;
            sql.push_str(&bundle.create);
            sql.push_str(&bundle.insert);
            warnings.extend(bundle.warnings);
        }
        "view" if include_create => {
            if creds.engine == EngineKind::Mssql {
                sql.push_str("GO\n");
            }
            sql.push_str(
                &create_view_sql(conn, creds, database, &object.schema, &object.name).await?,
            );
            sql.push_str("\n\n");
            if creds.engine == EngineKind::Mssql {
                sql.push_str("GO\n\n");
            }
        }
        "procedure" | "function" if include_create => {
            let body = script_routine(
                conn,
                creds,
                database,
                &object.schema,
                &object.name,
                &object.kind,
                None,
            )
            .await?;
            match creds.engine {
                EngineKind::Mssql => sql.push_str(&format!("GO\n{body}\nGO\n\n")),
                EngineKind::Mysql => {
                    sql.push_str(&format!("DELIMITER $$\n{body}\n$$\nDELIMITER ;\n\n"))
                }
                EngineKind::Postgres => sql.push_str(&format!("{body};\n\n")),
            }
        }
        _ => {}
    }
    Ok((sql, warnings))
}

struct TableBundle {
    create: String,
    insert: String,
    warnings: Vec<String>,
}

fn routine_rank(kind: &str) -> u8 {
    if kind == "function" { 0 } else { 1 }
}

async fn script_table_bundle(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    object: &DbObject,
    include_create: bool,
    include_data: bool,
) -> Result<TableBundle, String> {
    if let EngineConn::Mysql(inner) = conn {
        let create = if include_create {
            let mut statement = mysql::script_create(inner, database, &object.name, "table").await?;
            if !statement.ends_with('\n') {
                statement.push('\n');
            }
            statement.push('\n');
            statement
        } else {
            String::new()
        };
        let (insert, warnings) = if include_data {
            let data = mysql::fetch_rows(inner, database, &object.name, script::SCRIPT_ROW_LIMIT).await?;
            assemble_insert(EngineKind::Mysql, object, &data, None, false)
        } else {
            (String::new(), Vec::new())
        };
        return Ok(TableBundle { create, insert, warnings });
    }
    let (columns, primary_key) = match conn {
        EngineConn::Postgres(clients) => {
            let client = postgres::ensure(clients, creds, database).await?;
            postgres::script_table(client, &object.schema, &object.name).await?
        }
        EngineConn::Mssql(client) => {
            mssql::script_table(client, database, &object.schema, &object.name).await?
        }
        EngineConn::Mysql(_) | EngineConn::Closed => return Err("Connection is closed.".into()),
    };
    owned_table_bundle(
        conn,
        creds,
        database,
        object,
        columns,
        primary_key,
        include_create,
        include_data,
    )
    .await
}

async fn owned_table_bundle(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    object: &DbObject,
    columns: Vec<script::ScriptColumn>,
    primary_key: Vec<String>,
    include_create: bool,
    include_data: bool,
) -> Result<TableBundle, String> {
    let mut create = String::new();
    if include_create {
        create.push_str(&script::create_table_sql(
            creds.engine,
            &object.schema,
            &object.name,
            &columns,
            &primary_key,
        ));
        create.push('\n');
        if creds.engine == EngineKind::Mssql {
            create.push_str("GO\n");
        }
        create.push('\n');
    }
    let (insert, warnings) = if include_data {
        let data = fetch_rows(conn, creds, database, &object.schema, &object.name).await?;
        let identity = columns.iter().any(|column| column.identity && script::can_insert_column(creds.engine, column));
        assemble_insert(creds.engine, object, &data, Some(&columns), identity)
    } else {
        (String::new(), Vec::new())
    };
    Ok(TableBundle { create, insert, warnings })
}

fn assemble_insert(
    engine: EngineKind,
    object: &DbObject,
    data: &script::TableData,
    columns: Option<&[script::ScriptColumn]>,
    identity: bool,
) -> (String, Vec<String>) {
    let mut warnings = Vec::new();
    let mut sql = String::new();
    if data.truncated {
        let note = format!(
            "{}.{} was limited to {} rows.",
            object.schema,
            object.name,
            script::SCRIPT_ROW_LIMIT
        );
        warnings.push(note.clone());
        sql.push_str(&format!("-- {note}\n"));
    }
    let (names, types, rows) = match columns {
        Some(columns) => {
            let keep: Vec<&script::ScriptColumn> = columns
                .iter()
                .filter(|column| script::can_insert_column(engine, column))
                .collect();
            let indexes: Vec<Option<usize>> = keep
                .iter()
                .map(|column| {
                    data.columns
                        .iter()
                        .position(|name| name.eq_ignore_ascii_case(&column.name))
                })
                .collect();
            let names = keep.iter().map(|column| column.name.clone()).collect::<Vec<_>>();
            let types = keep.iter().map(|column| column.data_type.clone()).collect::<Vec<_>>();
            let rows = data
                .rows
                .iter()
                .map(|row| {
                    indexes
                        .iter()
                        .map(|index| index.and_then(|position| row.get(position).cloned()).unwrap_or(None))
                        .collect()
                })
                .collect();
            (names, types, rows)
        }
        None => (data.columns.clone(), Vec::new(), data.rows.clone()),
    };
    sql.push_str(&script::insert_sql(
        engine,
        &object.schema,
        &object.name,
        &names,
        &rows,
        identity,
        &types,
    ));
    if engine == EngineKind::Mssql && sql.contains("INSERT ") {
        if !sql.ends_with('\n') {
            sql.push('\n');
        }
        sql.push_str("GO\n");
    }
    (sql, warnings)
}

fn foreign_key_sql(
    engine: EngineKind,
    tables: &[DbObject],
    keys: Vec<script::ForeignKey>,
) -> String {
    let included: std::collections::HashSet<(String, String)> = tables
        .iter()
        .map(|object| (object.schema.to_ascii_lowercase(), object.name.to_ascii_lowercase()))
        .collect();
    let mut sql = String::new();
    for key in keys {
        let parent = (key.schema.to_ascii_lowercase(), key.table.to_ascii_lowercase());
        let referenced = (key.ref_schema.to_ascii_lowercase(), key.ref_table.to_ascii_lowercase());
        if !included.contains(&parent) || !included.contains(&referenced) {
            continue;
        }
        if key.columns.is_empty() || key.columns.len() != key.ref_columns.len() {
            continue;
        }
        sql.push_str(&script::add_foreign_key_sql(engine, &key));
        sql.push_str("\n\n");
    }
    sql
}

async fn create_view_sql(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    schema: &str,
    name: &str,
) -> Result<String, String> {
    match conn {
        EngineConn::Postgres(clients) => {
            let client = postgres::ensure(clients, creds, database).await?;
            postgres::script_view(client, schema, name).await
        }
        EngineConn::Mysql(conn) => mysql::script_create(conn, database, name, "view").await,
        EngineConn::Mssql(client) => mssql::script_routine(client, database, schema, name).await,
        EngineConn::Closed => Err("Connection is closed.".into()),
    }
}

async fn fetch_rows(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    schema: &str,
    name: &str,
) -> Result<script::TableData, String> {
    match conn {
        EngineConn::Postgres(clients) => {
            let client = postgres::ensure(clients, creds, database).await?;
            postgres::fetch_rows(client, schema, name, script::SCRIPT_ROW_LIMIT).await
        }
        EngineConn::Mysql(conn) => {
            mysql::fetch_rows(conn, database, name, script::SCRIPT_ROW_LIMIT).await
        }
        EngineConn::Mssql(client) => {
            mssql::fetch_rows(client, schema, name, script::SCRIPT_ROW_LIMIT).await
        }
        EngineConn::Closed => Err("Connection is closed.".into()),
    }
}

pub async fn execute(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    sql: &str,
    max_rows: usize,
) -> Result<QueryResponse, String> {
    execute_on(conn, creds, database, sql, max_rows, true).await
}

pub async fn execute_on(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    sql: &str,
    max_rows: usize,
    switch_database: bool,
) -> Result<QueryResponse, String> {
    for attempt in 0..2 {
        if switch_database {
            ensure_open(conn, creds).await?;
        } else if matches!(conn, EngineConn::Closed) {
            return Err("Transaction connection lost. Verify the outcome before retrying.".into());
        }
        let prepare = match conn {
            EngineConn::Mysql(inner) if switch_database => mysql::use_database(inner, database).await,
            EngineConn::Mssql(client) if switch_database && !mssql::starts_with_use(sql) => {
                mssql::use_database(client, database).await
            }
            _ => Ok(()),
        };
        if let Err(error) = prepare {
            if attempt == 0 && mark_for_reconnect(conn, &error) {
                continue;
            }
            return Err(error);
        }
        let outcome = match conn {
            EngineConn::Postgres(clients) => {
                let database = postgres_db(creds, database);
                let client = if switch_database {
                    postgres::ensure(clients, creds, database).await
                } else {
                    clients.get(database).filter(|c| !c.is_closed())
                        .ok_or_else(|| "Transaction connection lost.".to_string())
                };
                match client {
                    Ok(client) => postgres::execute(client, sql, max_rows).await,
                    Err(message) => Outcome::Failed {
                        drop_connection: is_connection_error(&message),
                        message,
                    },
                }
            }
            EngineConn::Mysql(inner) => mysql::execute(inner, sql, max_rows).await,
            EngineConn::Mssql(client) => mssql::execute(client, sql, max_rows).await,
            EngineConn::Closed => {
                return Err("Connection is closed.".into());
            }
        };
        // The server may have applied the statement before a transport failure.
        // Reconnect on the next explicit request, never replay a submitted batch.
        return apply(conn, outcome).map_err(|error| {
            if mark_for_reconnect(conn, &error) {
                format!("Connection lost. Execution outcome unknown. Verify before retrying. {error}")
            } else {
                error
            }
        });
    }
    Err("Connection is closed.".into())
}

pub fn routine_update_sql(engine: EngineKind, sql: &str) -> Result<(String, usize), String> {
    if engine != EngineKind::Mssql {
        return Err("Updating routines from a script is supported for SQL Server only.".into());
    }
    mssql::routine_update_sql(sql)
}

pub async fn capture_backup(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    plan: &backup::WritePlan,
    lock: bool,
) -> Result<backup::RowBackup, String> {
    let sql = backup::snapshot_sql(creds.engine, plan, lock);
    let response = execute_on(conn, creds, database, &sql, backup::MAX_BACKUP_ROWS, !lock)
        .await
        .map_err(|error| {
            format!(
                "Could not back up rows before {}. {error}\n\nThe statement was not run.",
                plan.kind.label()
            )
        })?;
    let set = response
        .result_sets
        .into_iter()
        .find(|set| !set.columns.is_empty())
        .unwrap_or(ResultSet {
            columns: Vec::new(),
            rows: Vec::new(),
            rows_affected: 0,
            truncated: false,
        });
    if set.truncated || set.rows.len() > backup::MAX_BACKUP_ROWS {
        return Err(backup::too_many_rows_message(plan.kind, &plan.preview));
    }
    if backup::payload_bytes(&set.rows) > backup::MAX_BACKUP_BYTES {
        return Err(backup::too_large_message(plan.kind, &plan.preview));
    }
    let (table_sql, catalog) = backup_target(conn, creds, database, &plan.table_parts).await?;
    let key_columns = catalog
        .iter()
        .filter(|column| column.primary_key)
        .filter_map(|column| named(&set.columns, &column.name))
        .collect::<Vec<_>>();
    if plan.kind == backup::WriteKind::Update && !set.rows.is_empty() && key_columns.is_empty() {
        return Err(format!(
            "This UPDATE on {table_sql} cannot be rolled back because the table has no primary key. The statement was not run.\n\n{}",
            plan.preview
        ));
    }
    if plan.kind == backup::WriteKind::Update {
        if let Some(column) = key_columns.iter().find(|key| {
            plan.set_columns
                .iter()
                .any(|assigned| assigned.eq_ignore_ascii_case(key))
        }) {
            return Err(format!(
                "This UPDATE changes the primary key column {column}, so a later rollback could not find the rows. The statement was not run.\n\n{}",
                plan.preview
            ));
        }
    }
    let write_columns = set
        .columns
        .iter()
        .filter(|name| match plan.kind {
            backup::WriteKind::Delete => !flagged(&catalog, name, |column| column.generated),
            backup::WriteKind::Update => {
                !key_columns.iter().any(|key| key.eq_ignore_ascii_case(name))
                    && !flagged(&catalog, name, |column| column.generated || column.identity)
            }
        })
        .cloned()
        .collect::<Vec<_>>();
    let identity_insert = creds.engine == EngineKind::Mssql
        && plan.kind == backup::WriteKind::Delete
        && write_columns
            .iter()
            .any(|name| flagged(&catalog, name, |column| column.identity));
    let overriding_system = creds.engine == EngineKind::Postgres
        && plan.kind == backup::WriteKind::Delete
        && write_columns
            .iter()
            .any(|name| flagged(&catalog, name, |column| column.identity_always));
    Ok(backup::RowBackup {
        statement_index: plan.statement_index,
        kind: plan.kind,
        table_sql,
        columns: set.columns,
        rows: set.rows,
        key_columns,
        write_columns,
        identity_insert,
        overriding_system,
    })
}

async fn backup_target(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    parts: &[String],
) -> Result<(String, Vec<backup::BackupColumn>), String> {
    match conn {
        EngineConn::Postgres(clients) => {
            let database = postgres_db(creds, database);
            let client = clients.get(database).filter(|c| !c.is_closed())
                .ok_or_else(|| "Backup connection lost.".to_string())?;
            let (schema, table) = postgres::resolve_backup_table(client, parts).await?;
            let columns = postgres::backup_columns(client, &schema, &table).await?;
            Ok((
                format!("{}.{}", quote_pg(&schema), quote_pg(&table)),
                columns,
            ))
        }
        EngineConn::Mysql(inner) => {
            let (schema, table) = match parts {
                [table] => (database.to_string(), table.clone()),
                [schema, table] => (schema.clone(), table.clone()),
                _ => {
                    return Err("MySQL backups support database.table names only. The statement was not run.".into());
                }
            };
            if schema.is_empty() {
                return Err("Choose a database before updating or deleting rows. The statement was not run.".into());
            }
            let columns = mysql::backup_columns(inner, &schema, &table).await?;
            Ok((
                format!("{}.{}", quote_mysql(&schema), quote_mysql(&table)),
                columns,
            ))
        }
        EngineConn::Mssql(client) => {
            let (db, schema, table) = match parts {
                [table] => (database.to_string(), None, table.clone()),
                [schema, table] => (database.to_string(), Some(schema.clone()), table.clone()),
                [db, schema, table] => (db.clone(), Some(schema.clone()), table.clone()),
                _ => {
                    return Err(
                        "SQL Server backups support database.schema.table names only. The statement was not run."
                            .into(),
                    );
                }
            };
            if db.is_empty() {
                return Err("Choose a database before updating or deleting rows. The statement was not run.".into());
            }
            let (schema_name, table_name, columns) =
                mssql::backup_columns(client, &db, schema.as_deref(), &table).await?;
            Ok((
                format!(
                    "{}.{}.{}",
                    quote_mssql(&db),
                    quote_mssql(&schema_name),
                    quote_mssql(&table_name)
                ),
                columns,
            ))
        }
        EngineConn::Closed => Err("Connection is closed.".into()),
    }
}

fn named(columns: &[String], name: &str) -> Option<String> {
    columns
        .iter()
        .find(|column| column.eq_ignore_ascii_case(name))
        .cloned()
}

fn flagged(
    catalog: &[backup::BackupColumn],
    name: &str,
    flag: impl Fn(&backup::BackupColumn) -> bool,
) -> bool {
    catalog
        .iter()
        .any(|column| column.name.eq_ignore_ascii_case(name) && flag(column))
}

pub async fn parse(
    conn: &mut EngineConn,
    creds: &Credentials,
    database: &str,
    sql: &str,
) -> Result<QueryResponse, String> {
    for attempt in 0..2 {
        ensure_open(conn, creds).await?;
        let prepare = match conn {
            EngineConn::Mysql(inner) => mysql::use_database(inner, database).await,
            EngineConn::Mssql(client) => mssql::use_database(client, database).await,
            _ => Ok(()),
        };
        if let Err(error) = prepare {
            if attempt == 0 && mark_for_reconnect(conn, &error) {
                continue;
            }
            return Err(error);
        }
        let outcome = match conn {
            EngineConn::Postgres(clients) => {
                let database = postgres_db(creds, database);
                match postgres::ensure(clients, creds, database).await {
                    Ok(client) => postgres::parse(client, sql).await,
                    Err(message) => Outcome::Failed {
                        drop_connection: is_connection_error(&message),
                        message,
                    },
                }
            }
            EngineConn::Mysql(inner) => mysql::parse(inner, sql).await,
            EngineConn::Mssql(client) => mssql::parse(client, sql).await,
            EngineConn::Closed => {
                return Err("Connection is closed.".into());
            }
        };
        match apply(conn, outcome) {
            Ok(response) => return Ok(response),
            Err(error) if attempt == 0 && mark_for_reconnect(conn, &error) => continue,
            Err(error) => return Err(error),
        }
    }
    Err("Connection is closed.".into())
}

async fn ensure_open(conn: &mut EngineConn, creds: &Credentials) -> Result<(), String> {
    if let EngineConn::Postgres(clients) = conn {
        clients.retain(|_, client| !client.is_closed());
    }
    if matches!(conn, EngineConn::Closed) {
        *conn = open(creds).await?;
    }
    Ok(())
}

fn mark_for_reconnect(conn: &mut EngineConn, error: &str) -> bool {
    if matches!(conn, EngineConn::Closed) || is_connection_error(error) {
        *conn = EngineConn::Closed;
        true
    } else {
        false
    }
}

pub(crate) fn is_connection_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "connection is closed",
        "connection closed",
        "connection reset",
        "connection refused",
        "connection aborted",
        "connection lost",
        "broken pipe",
        "broken connection",
        "not connected",
        "server has gone away",
        "server closed the connection",
        "communication link failure",
        "unexpected eof",
        "os error 104",
        "os error 32",
        "os error 54",
        "os error 10054",
        "i/o error",
        "io error",
        "input/output error",
        "network is unreachable",
        "temporarily unavailable",
        "tls handshake eof",
        "can not write to the stream",
        "can not read from the stream",
        "stream closed",
    ];
    MARKERS.iter().any(|marker| lower.contains(marker))
}

fn apply(conn: &mut EngineConn, outcome: Outcome) -> Result<QueryResponse, String> {
    match outcome {
        Outcome::Done {
            response,
            drop_connection,
        } => {
            if drop_connection {
                *conn = EngineConn::Closed;
            }
            Ok(response)
        }
        Outcome::Failed {
            message,
            drop_connection,
        } => {
            if drop_connection || is_connection_error(&message) {
                *conn = EngineConn::Closed;
            }
            Err(message)
        }
    }
}

fn postgres_db<'a>(creds: &'a Credentials, database: &'a str) -> &'a str {
    if !database.is_empty() {
        database
    } else if !creds.database.is_empty() {
        creds.database.as_str()
    } else {
        "postgres"
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance with empty qa_source and qa_target databases"]
async fn script_postgres_roundtrip() {
    let creds = Credentials {
        engine: EngineKind::Postgres, host: "127.0.0.1".into(),
        port: std::env::var("DBMANAGER_QA_PORT").unwrap().parse().unwrap(),
        username: "qa".into(), password: String::new(), windows_auth: false,
        database: "qa_source".into(), trust_cert: false, encrypt: false, ssl: false,
    };
    let source = postgres::connect(&creds, "qa_source").await.unwrap();
    let target = postgres::connect(&creds, "qa_target").await.unwrap();
    source.batch_execute("CREATE TABLE parent (id integer PRIMARY KEY);
        CREATE TABLE child (id integer PRIMARY KEY, parent_id integer REFERENCES parent(id), note text);
        INSERT INTO parent VALUES (1); INSERT INTO child VALUES (2,1,'O''Brien');").await.unwrap();
    let mut conn = EngineConn::Postgres(HashMap::from([("qa_source".into(), source)]));
    let mut options = ScriptOptions::basic(true, true);
    options.include_database = false;
    options.include_dependencies = true;
    options.selected = Some(vec![("public".into(), "child".into(), "table".into())]);
    let result = generate_script(&mut conn, &creds, "qa_source", "", "", "database", options).await.unwrap();
    target.batch_execute(&result.sql).await.unwrap();
    let row = target.query_one("SELECT note FROM child JOIN parent ON parent.id=child.parent_id", &[]).await.unwrap();
    assert_eq!(row.get::<_, String>(0), "O'Brien");
    assert_eq!(target.execute("INSERT INTO child VALUES (3,99,NULL)", &[]).await.unwrap_err().code(),
        Some(&tokio_postgres::error::SqlState::FOREIGN_KEY_VIOLATION));
}
