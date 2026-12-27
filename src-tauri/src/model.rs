use serde::{Deserialize, Serialize};

pub const STORE_ROW_LIMIT: usize = HARD_ROW_LIMIT;
pub const HARD_ROW_LIMIT: usize = 20_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EngineKind {
    Mssql,
    Postgres,
    Mysql,
}

impl EngineKind {
    pub fn default_port(self) -> u16 {
        match self {
            Self::Mssql => 1433,
            Self::Postgres => 5432,
            Self::Mysql => 3306,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Credentials {
    pub engine: EngineKind,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub windows_auth: bool,
    pub database: String,
    pub trust_cert: bool,
    pub encrypt: bool,
    pub ssl: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    #[serde(default)]
    pub environment: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub folder: String,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub pinned_at: Option<i64>,
    pub id: String,
    pub name: String,
    pub engine: EngineKind,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default, skip_serializing)]
    pub password: String,
    #[serde(default)]
    pub windows_auth: bool,
    pub database: String,
    pub trust_cert: bool,
    pub encrypt: bool,
    pub ssl: bool,
    pub remember_password: bool,
    #[serde(default)]
    pub last_connected_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResponse {
    pub id: String,
    pub name: String,
    pub engine: EngineKind,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub database: String,
    pub databases: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbObject {
    pub schema: String,
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub created: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_count: Option<i64>,
    #[serde(default)]
    pub size_bytes: Option<i64>,
    #[serde(default)]
    pub modified: Option<String>,
}

impl DbObject {
    pub fn plain(
        schema: impl Into<String>,
        name: impl Into<String>,
        kind: impl Into<String>,
    ) -> Self {
        Self {
            schema: schema.into(),
            name: name.into(),
            kind: kind.into(),
            created: String::new(),
            row_count: None,
            size_bytes: None,
            modified: None,
        }
    }
}

pub fn parse_row_count(value: Option<String>) -> Option<i64> {
    let text = value?;
    let head = text.trim().split(['.', 'e', 'E']).next().unwrap_or("");
    let digits: String = head
        .chars()
        .filter(|ch| ch.is_ascii_digit() || *ch == '-')
        .collect();
    if digits.is_empty() || digits == "-" {
        return None;
    }
    let parsed = digits.parse::<i64>().ok()?;
    if parsed < 0 { None } else { Some(parsed) }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnRef {
    pub schema: String,
    pub table: String,
    pub name: String,
    pub data_type: String,
    pub nullable: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultSet {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    pub rows_affected: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryMessage {
    pub level: String,
    pub text: String,
}

impl QueryMessage {
    pub fn info(text: impl Into<String>) -> Self {
        Self {
            level: "info".into(),
            text: text.into(),
        }
    }

    pub fn warn(text: impl Into<String>) -> Self {
        Self {
            level: "warn".into(),
            text: text.into(),
        }
    }

    pub fn affected(count: u64) -> Self {
        let noun = if count == 1 { "row" } else { "rows" };
        Self::info(format!("({count} {noun} affected)"))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptResult {
    pub sql: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResponse {
    pub result_sets: Vec<ResultSet>,
    pub messages: Vec<QueryMessage>,
    pub elapsed_ms: u128,
}

#[allow(dead_code)]
pub fn quote_pg(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub fn quote_mssql(name: &str) -> String {
    format!("[{}]", name.replace(']', "]]"))
}

pub fn quote_mysql(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

pub fn default_database(engine: EngineKind, database: &str) -> String {
    let database = database.trim();
    if !database.is_empty() {
        return database.to_string();
    }
    match engine {
        EngineKind::Mssql => "master".into(),
        EngineKind::Postgres => "postgres".into(),
        EngineKind::Mysql => String::new(),
    }
}

pub fn display_name(name: &str, host: &str, port: u16) -> String {
    let name = name.trim();
    if name.is_empty() {
        format!("{host},{port}")
    } else {
        name.to_string()
    }
}

pub fn require_ident(name: &str, label: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(format!("{label} is required."));
    }
    if name.len() > 128 || name.chars().any(|c| c.is_control() || c == ';') {
        return Err(format!("{label} contains invalid characters."));
    }
    Ok(name.to_string())
}

pub fn protected_database(engine: EngineKind, name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    match engine {
        EngineKind::Mssql => matches!(name.as_str(), "master" | "model" | "msdb" | "tempdb"),
        EngineKind::Postgres => matches!(name.as_str(), "template0" | "template1"),
        EngineKind::Mysql => matches!(
            name.as_str(),
            "mysql" | "information_schema" | "performance_schema" | "sys"
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_profiles_default_to_sql_authentication() {
        let json = serde_json::json!({
            "id": "old", "name": "Server", "engine": "mssql", "host": "localhost",
            "port": 1433, "username": "sa", "password": "", "database": "master",
            "trustCert": true, "encrypt": true, "ssl": false, "rememberPassword": false
        });
        let profile: Profile = serde_json::from_value(json.clone()).unwrap();
        assert!(!profile.windows_auth);
        let mut integrated = json;
        integrated["windowsAuth"] = serde_json::json!(true);
        let profile: Profile = serde_json::from_value(integrated).unwrap();
        assert!(profile.windows_auth);
        assert_eq!(serde_json::to_value(profile).unwrap()["windowsAuth"], true);
    }

    #[test]
    fn quotes_identifiers() {
        assert_eq!(quote_pg("a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_mssql("a]b"), "[a]]b]");
        assert_eq!(quote_mysql("a`b"), "`a``b`");
    }

    #[test]
    fn fills_default_database() {
        assert_eq!(default_database(EngineKind::Mssql, "  "), "master");
        assert_eq!(default_database(EngineKind::Postgres, ""), "postgres");
        assert_eq!(default_database(EngineKind::Mysql, ""), "");
        assert_eq!(default_database(EngineKind::Mysql, " app "), "app");
    }

    #[test]
    fn rejects_bad_identifiers() {
        assert!(require_ident("  ", "Name").is_err());
        assert!(require_ident("a;b", "Name").is_err());
        assert_eq!(require_ident(" Orders ", "Name").unwrap(), "Orders");
        assert!(protected_database(EngineKind::Mssql, "master"));
        assert!(!protected_database(EngineKind::Postgres, "postgres"));
        assert!(protected_database(EngineKind::Mysql, "information_schema"));
    }
}
