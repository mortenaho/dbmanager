const UNAVAILABLE: &str = "Credential store unavailable. Unlock it or enter a password for this session.";

#[cfg(windows)]
mod platform {
    use super::UNAVAILABLE;
    use windows_sys::Win32::Foundation::{ERROR_NOT_FOUND, GetLastError};
    use windows_sys::Win32::Security::Credentials::*;

    fn target(id: &str) -> Vec<u16> {
        format!("com.dbmanager.app/connection/{id}").encode_utf16().chain([0]).collect()
    }

    pub fn put(id: &str, password: &str) -> Result<(), String> {
        let mut key = target(id);
        let mut user = target(id);
        let mut bytes = password.as_bytes().to_vec();
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: key.as_mut_ptr(),
            UserName: user.as_mut_ptr(),
            CredentialBlobSize: bytes.len().try_into().map_err(|_| UNAVAILABLE)?,
            CredentialBlob: bytes.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        // All pointers refer to owned buffers kept alive for this synchronous call.
        if unsafe { CredWriteW(&credential, 0) } == 0 {
            let code = std::io::Error::last_os_error();
            return Err(format!("{UNAVAILABLE} (CredWrite: {code})"));
        }
        Ok(())
    }

    pub fn get(id: &str) -> Result<String, String> {
        let mut ptr = std::ptr::null_mut();
        // CredReadW owns the returned allocation until we release it with CredFree.
        unsafe {
            if CredReadW(target(id).as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) == 0 {
                let code = std::io::Error::last_os_error();
                return Err(format!("{UNAVAILABLE} (CredRead: {code})"));
            }
            let bytes = if (*ptr).CredentialBlobSize == 0 {
                Vec::new()
            } else {
                std::slice::from_raw_parts((*ptr).CredentialBlob, (*ptr).CredentialBlobSize as usize).to_vec()
            };
            CredFree(ptr.cast());
            String::from_utf8(bytes).map_err(|_| UNAVAILABLE.into())
        }
    }

    pub fn remove(id: &str) -> Result<(), String> {
        let key = target(id);
        // Missing entries are already deleted.
        unsafe {
            if CredDeleteW(key.as_ptr(), CRED_TYPE_GENERIC, 0) == 0 && GetLastError() != ERROR_NOT_FOUND {
                return Err(UNAVAILABLE.into());
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::UNAVAILABLE;
    use std::{io::Write, process::{Command, Stdio}};

    fn run(action: &str, id: &str, input: Option<&str>) -> Result<String, String> {
        let mut cmd = Command::new("/usr/bin/secret-tool");
        cmd.arg(action);
        if input.is_some() {
            cmd.arg("--label=DB Manager connection");
        }
        let mut child = cmd.args(["application", "com.dbmanager.app", "connection", id])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null())
            .spawn().map_err(|_| "Install libsecret-tools and enable a Secret Service keyring.")?;
        let mut stdin = child.stdin.take().ok_or(UNAVAILABLE)?;
        let sent = stdin.write_all(input.unwrap_or_default().as_bytes());
        drop(stdin);
        let output = child.wait_with_output().map_err(|_| UNAVAILABLE)?;
        if sent.is_err() || !output.status.success() { return Err(UNAVAILABLE.into()); }
        String::from_utf8(output.stdout).map_err(|_| UNAVAILABLE.into())
    }

    pub fn put(id: &str, password: &str) -> Result<(), String> {
        run("store", id, Some(password)).map(|_| ())
    }
<<<<<<< HEAD
    pub fn get(id: &str) -> Result<String, String> {
        // secret-tool may append a newline outside the serialized JSON entry.
        run("lookup", id, None).map(|value| value.trim_end_matches(['\r', '\n']).to_owned())
    }
=======
    pub fn get(id: &str) -> Result<String, String> { run("lookup", id, None) }
>>>>>>> ecb9b8245b8e6328f03fc642d45a5bfe77bcb0f0
    pub fn remove(id: &str) -> Result<(), String> { run("clear", id, None).map(|_| ()) }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod platform {
    use super::UNAVAILABLE;
    pub fn put(_: &str, _: &str) -> Result<(), String> { Err(UNAVAILABLE.into()) }
    pub fn get(_: &str) -> Result<String, String> { Err(UNAVAILABLE.into()) }
    pub fn remove(_: &str) -> Result<(), String> { Err(UNAVAILABLE.into()) }
}

pub use platform::{get, remove};
pub fn store(id: &str, password: &str) -> Result<(), String> {
    platform::put(id, password)?;
    if get(id)? != password { return Err(UNAVAILABLE.into()); }
    Ok(())
}
