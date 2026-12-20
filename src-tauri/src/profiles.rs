mod vault;
use std::path::PathBuf;
use std::sync::Mutex;

static PROFILE_LOCK: Mutex<()> = Mutex::new(());

use tauri::{AppHandle, Manager};

use crate::model::Profile;

fn profiles_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("connections.json"))
}

pub fn load(app: &AppHandle) -> Result<Vec<Profile>, String> {
    let _guard = PROFILE_LOCK.lock().map_err(|_| "Profile lock failed.")?;
    read_profiles(app)
}

fn read_profiles(app: &AppHandle) -> Result<Vec<Profile>, String> {
    let path = profiles_path(app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let mut profiles: Vec<Profile> = serde_json::from_slice(&bytes).map_err(|_| "Invalid connection profile file.")?;
    if migrate(&mut profiles, vault::store)? {
        write(app, &profiles)?;
    }
    Ok(profiles)
}

// Keep the destination inside the vault as well, so editing connections.json
// cannot redirect a saved password to another host or weaken TLS settings.
fn destination(profile: &Profile) -> serde_json::Value {
    serde_json::json!([
        profile.engine, profile.host.to_ascii_lowercase(), profile.port, profile.username,
        profile.encrypt, profile.trust_cert, profile.ssl
    ])
}

fn entry(profile: &Profile) -> String {
    serde_json::json!([destination(profile), profile.password]).to_string()
}

fn decode(profile: &Profile, value: &str) -> Result<String, String> {
    let (target, secret): (serde_json::Value, String) = serde_json::from_str(value)
        .map_err(|_| "Invalid saved credential. Enter the password again.")?;
    if target != destination(profile) {
        return Err("Saved credential does not match this server.".into());
    }
    Ok(secret)
}

fn migrate(
    profiles: &mut [Profile],
    store: impl Fn(&str, &str) -> Result<(), String>,
) -> Result<bool, String> {
    let mut changed = false;
    for profile in profiles {
        if profile.password.is_empty() { continue; }
        if profile.remember_password && !profile.windows_auth {
            if profile.id.is_empty() { profile.id = uuid::Uuid::new_v4().to_string(); }
            store(&profile.id, &entry(profile)).map_err(|e| format!("Password migration incomplete. Original file retained. {e}"))?;
        }
        profile.password.clear();
        changed = true;
    }
    Ok(changed)
}

pub fn password(app: &AppHandle, id: &str, payload: &crate::commands::ConnectPayload) -> Result<String, String> {
    let _guard = PROFILE_LOCK.lock().map_err(|_| "Profile lock failed.")?;
    let profile = read_profiles(app)?.into_iter().find(|p| p.id == id)
        .ok_or("Saved connection not found.")?;
    if !profile.remember_password || profile.windows_auth || payload.windows_auth
        || profile.engine != payload.engine || !profile.host.eq_ignore_ascii_case(payload.host.trim())
        || profile.port != payload.port || profile.username != payload.username
        || profile.trust_cert != payload.trust_cert || profile.ssl != payload.ssl || profile.encrypt != payload.encrypt {
        return Err("Connection settings changed. Enter the password again.".into());
    }
    decode(&profile, &vault::get(id)?)
}

pub fn save_one(app: &AppHandle, mut profile: Profile) -> Result<Profile, String> {
    if profile.windows_auth {
        profile.username.clear();
        profile.remember_password = false;
    }
    if !profile.remember_password {
        profile.password.clear();
    }
    let _guard = PROFILE_LOCK.lock().map_err(|_| "Profile lock failed.")?;
    let mut profiles = read_profiles(app)?;
    if profile.id.trim().is_empty() {
        profile.id = uuid::Uuid::new_v4().to_string();
    }
    profile.folder = profile.folder.trim().to_owned();
    profile.name = profile.name.trim().to_owned();
    validate_name(&profiles, &profile)?;
    if profile.password.is_empty() { profile.remember_password = false; }
    if profile.remember_password {
        vault::store(&profile.id, &entry(&profile))?;
    }
    profile.password.clear();
    if !profile.remember_password && profiles.iter().any(|old| old.id == profile.id && old.remember_password) {
        vault::remove(&profile.id)?;
    }
    profiles.retain(|item| item.id != profile.id);
    profiles.insert(0, profile.clone());
    write(app, &profiles)?;
    Ok(profile)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Organization {
    id: String,
    folder: String,
    favorite: bool,
    pinned_at: Option<i64>,
}

fn validate_name(profiles: &[Profile], candidate: &Profile) -> Result<(), String> {
    let folder = candidate.folder.trim().to_lowercase();
    let name = candidate.name.trim().to_lowercase();
    if profiles.iter().any(|p| p.id != candidate.id
        && p.folder.trim().to_lowercase() == folder && p.name.trim().to_lowercase() == name) {
        return Err("A profile with this name already exists in this folder.".into());
    }
    Ok(())
}

pub fn organize(app: &AppHandle, changes: Vec<Organization>) -> Result<Vec<Profile>, String> {
    let _guard = PROFILE_LOCK.lock().map_err(|_| "Profile lock failed.")?;
    let mut profiles = read_profiles(app)?;
    let mut moved = std::collections::HashSet::new();
    for change in changes {
        let p = profiles.iter_mut().find(|p| p.id == change.id).ok_or("Profile not found.")?;
        if p.folder != change.folder.trim() { moved.insert(p.id.clone()); }
        p.folder = change.folder.trim().to_string();
        p.favorite = change.favorite;
        p.pinned_at = change.pinned_at;
    }
    for p in profiles.iter().filter(|p| moved.contains(&p.id)) {
        validate_name(&profiles, p)?;
    }
    write(app, &profiles)?;
    Ok(profiles)
}

pub fn delete(app: &AppHandle, id: &str) -> Result<(), String> {
    let _guard = PROFILE_LOCK.lock().map_err(|_| "Profile lock failed.")?;
    let mut profiles = read_profiles(app)?;
    if profiles.iter().any(|p| p.id == id && p.remember_password) {
        vault::remove(id)?;
    }
    profiles.retain(|item| item.id != id);
    write(app, &profiles)
}

fn write(app: &AppHandle, profiles: &[Profile]) -> Result<(), String> {
    let path = profiles_path(app)?;
    let json = serde_json::to_vec_pretty(profiles).map_err(|e| e.to_string())?;
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&temp, json).and_then(|_| std::fs::rename(&temp, path)).map_err(|e| {
        let _ = std::fs::remove_file(temp);
        e.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy() -> Profile {
        serde_json::from_str(r#"{
            "id":"test","name":"Dev","engine":"mssql","host":"localhost","port":1433,
            "username":"demo","password":"fixture-only","database":"test",
            "encrypt":true,"trustCert":false,"ssl":false,"rememberPassword":true
        }"#).unwrap()
    }

    #[test]
    fn names_are_unique_within_folder_only() {
        let mut original = legacy();
        original.folder = "Team".into();
        let mut copy = original.clone();
        let profiles = [original];
        assert!(validate_name(&profiles, &copy).is_ok());
        copy.id = "copy".into();
        copy.folder = " team ".into();
        copy.name = " DEV ".into();
        assert!(validate_name(&profiles, &copy).is_err());
        copy.folder = "Other".into();
        assert!(validate_name(&profiles, &copy).is_ok());
    }

    #[test]
    fn migration_and_serialization() {
        let mut rows = vec![legacy()];
        let json = serde_json::to_string(&rows).unwrap();
        assert!(!json.contains("fixture-only"));
        assert!(!json.contains("\"password\""));
        let clean: Vec<Profile> = serde_json::from_str(&json).unwrap();
        assert!(clean[0].password.is_empty());
        assert!(migrate(&mut rows, |id, value| {
            assert_eq!(id, "test");
            assert_eq!(decode(&legacy(), value).unwrap(), "fixture-only");
            Ok(())
        }).unwrap());
        assert!(rows[0].password.is_empty());
        assert!(!migrate(&mut rows, |_, _| panic!()).unwrap());
    }

    #[test]
    fn locked_store_does_not_clear_legacy_password() {
        let mut rows = vec![legacy()];
        assert!(migrate(&mut rows, |_, _| Err("locked".into())).is_err());
        assert_eq!(rows[0].password, "fixture-only");
    }

    #[test]
    fn destination_must_match() {
        let mut profile = legacy();
        let data = entry(&profile);
        profile.trust_cert = true;
        assert!(decode(&profile, &data).is_err());
        profile.trust_cert = false;
        profile.host = "other".into();
        assert!(decode(&profile, &data).is_err());
    }

    #[test]
    fn temporary_password_is_never_migrated() {
        let mut rows = vec![legacy()];
        rows[0].remember_password = false;
        assert!(migrate(&mut rows, |_, _| panic!()).unwrap());
        assert!(rows[0].password.is_empty());
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "uses a disposable Windows Credential Manager entry"]
    fn windows_store_roundtrip() {
        let id = uuid::Uuid::new_v4().to_string();
        let result = vault::store(&id, "temporary-fixture");
        let removed = vault::remove(&id);
        result.unwrap();
        removed.unwrap();
        assert!(vault::get(&id).is_err());
    }
}
