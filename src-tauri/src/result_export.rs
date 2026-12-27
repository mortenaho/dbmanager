use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

struct Output {
    id: String,
    file: Option<File>,
    temporary: PathBuf,
    destination: PathBuf,
}

impl Drop for Output {
    fn drop(&mut self) {
        self.file.take();
        let _ = std::fs::remove_file(&self.temporary);
    }
}

impl Output {
    fn create(destination: PathBuf, id: String) -> std::io::Result<Self> {
        let temporary = destination.with_file_name(format!(".dbm-{}.part", uuid::Uuid::new_v4()));
        let file = OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        Ok(Self { id, file: Some(file), temporary, destination })
    }

    fn commit(mut self) -> std::io::Result<()> {
        self.file.take().unwrap().sync_all()?;
        std::fs::rename(&self.temporary, &self.destination)
    }
}

#[derive(Default)]
pub struct Pending(Mutex<Option<Output>>);

#[tauri::command]
pub async fn export_chunk(
    state: tauri::State<'_, Pending>,
    id: String,
    path: Option<String>,
    data: Option<String>,
    finish: Option<bool>,
) -> Result<(), String> {
    let bytes = data.as_deref().map(crate::commands::decode_base64).transpose()?;
    let mut slot = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(path) = path {
        if slot.is_some() { return Err("Another export is in progress.".into()); }
        if path.trim().is_empty() { return Err("Choose an export file.".into()); }
        *slot = Some(Output::create(path.into(), id.clone()).map_err(|e| e.to_string())?);
    }
    if slot.as_ref().map(|s| &s.id) != Some(&id) {
        return Err("Export session not found.".into());
    }
    let mut output = slot.take().unwrap();
    if let Some(bytes) = bytes {
        output.file.as_mut().unwrap().write_all(&bytes).map_err(|e| e.to_string())?;
        *slot = Some(output);
    } else if finish == Some(true) {
        output.commit().map_err(|e| e.to_string())?;
    }
    // A request without data or finish drops the temporary file.
    Ok(())
}

#[test]
fn cancelled_export_preserves_original_and_commit_replaces_it() {
    let path = std::env::current_dir().unwrap().join(format!("{}.json", uuid::Uuid::new_v4()));
    std::fs::write(&path, "original").unwrap();
    let mut output = Output::create(path.clone(), "test".into()).unwrap();
    output.file.as_mut().unwrap().write_all(b"partial").unwrap();
    let temp = output.temporary.clone();
    drop(output);
    assert!(!temp.exists());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
    let mut output = Output::create(path.clone(), "test".into()).unwrap();
    output.file.as_mut().unwrap().write_all(b"complete").unwrap();
    output.commit().unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "complete");
    std::fs::remove_file(path).unwrap();
}
