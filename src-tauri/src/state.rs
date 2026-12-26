use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex as StdMutex};

use tokio::sync::Mutex;

use crate::db::{EngineConn, QueryCancel};
use crate::model::Credentials;

pub struct ManualTransaction {
    pub owner: String,
    pub database: String,
    pub session: Session,
    pub cancel: Option<QueryCancel>,
    pub pending: Mutex<Vec<(i64, Vec<crate::history::NewBackup>)>>,
    pub failed: AtomicBool,
}

pub struct DbState {
    pub transactions: Mutex<HashMap<String, Arc<ManualTransaction>>>,
    pub sessions: Mutex<HashMap<String, Arc<Session>>>,
}

impl Default for DbState {
    fn default() -> Self {
        Self {
            transactions: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

pub struct Session {
    pub read_only: bool,
    pub creds: Credentials,
    pub conn: Mutex<EngineConn>,
    pub active_cancel: StdMutex<Option<(Option<String>, QueryCancel)>>,
    pub cancelled: AtomicBool,
}
